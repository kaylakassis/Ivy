// One automatic charge per approved billing period.
//
// A client approves autopay in words: "Visa ending in 4242, every month, up
// to $100.00". The approval used to bind only the card and the amount. The
// owner could then change the series to weekly and move its next run into
// the past; the nightly job issued one invoice per missed week and charged
// the saved card for each one, all on the same night, each within the
// approved amount.
//
// Real handlers against local Postgres. Stripe is answered here
// (outbound.answer); every PaymentIntent the app tries to create is counted.
//
//   [1] a client approves monthly autopay; the first month charges once
//   [2] THE HOLE: weekly + a start date 8 weeks back, through the owner's API
//   [3] same cadence, start date moved 3 months back
//   [4] the schedule changed some other way while the approval stayed active
//   [5] two invoices of one series charged at the same moment
//   [6] an ordinary next month still charges, and so does a retry
//   [7] words
//
// Run: node --import ./tests/bootstrap.mjs ./tests/autopay-one-charge-per-period.test.mjs
import crypto from 'node:crypto';
process.env.STRIPE_SECRET_KEY = 'sk_test_autopay_period';
process.env.CRON_SECRET = 'cron-autopay-period-test-secret-32chars';
process.env.APP_URL ||= 'https://www.joinivy.ai';

const { outbound } = await import('./_lib/outbound.mjs');
const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const cronHandler = (await import('../api/cron/recurring-invoices.js')).default;
const ownerAutopay = (await import('../api/recurring-invoices/autopay.js')).default;
const seriesHandler = (await import('../api/recurring-invoices/[id].js')).default;
const meAutopay = (await import('../api/me/autopay.js')).default;
const { chargeInvoiceAutopay } = await import('../api/_lib/autopay.js');
const { skipWords, invoiceAutopayLine } = await import('../src/lib/autopayRules.js');

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

// ── Stripe stand-in: every charge the app asks for is counted ─────────
const charges = [];          // { amount, customer, key }
const idem = new Map();
let chargeMode = 'succeed';
let piSeq = 0;
outbound.answer('api.stripe.com', async (url, init) => {
  const p = url.pathname;
  const method = (init.method || 'GET').toUpperCase();
  const params = new URLSearchParams(init.body ? String(init.body) : '');
  if (p === '/v1/payment_intents' && method === 'POST') {
    await new Promise((r) => setTimeout(r, 25)); // let two callers overlap
    const key = (init.headers || {})['Idempotency-Key'];
    if (key && idem.has(key)) return idem.get(key);
    const amount = Number(params.get('amount'));
    const meta = {};
    for (const [k, v] of params.entries()) { const m = /^metadata\[(.+)\]$/.exec(k); if (m) meta[m[1]] = v; }
    const id = `pi_period_${++piSeq}`;
    charges.push({ amount, customer: params.get('customer'), key, invoiceId: meta.invoice_id });
    const answer = chargeMode === 'succeed'
      ? { status: 200, body: { id, status: 'succeeded', amount, amount_received: amount, currency: params.get('currency'), customer: params.get('customer'), payment_method: params.get('payment_method'), metadata: meta, latest_charge: `ch_${id}` } }
      : { status: 402, body: { error: { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card has insufficient funds.', payment_intent: { id } } } };
    if (key) idem.set(key, answer);
    return answer;
  }
  let m;
  if ((m = p.match(/^\/v1\/payment_methods\/(pm_period_\w+)$/))) {
    return { status: 200, body: { id: m[1], type: 'card', customer: `cus_${m[1].slice(3)}`, card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2031 } } };
  }
  return { status: 200, body: {} };
});

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s; return this; },
  };
}
const hdrs = (userId) => ({
  host: 'www.joinivy.ai', origin: 'https://www.joinivy.ai', 'user-agent': 'PeriodTest/1.0',
  'x-forwarded-for': '198.18.9.9', 'content-type': 'application/json',
  ...(userId ? { cookie: `ivy_session=${signSession(userId)}` } : {}),
});
async function call(handler, { method = 'POST', userId, body, query = {} }) {
  const res = mkRes();
  await handler({ method, headers: hdrs(userId), query, body }, res);
  return res;
}
async function cron() {
  const res = mkRes();
  await cronHandler({ method: 'GET', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, query: {} }, res);
  return res;
}
const dayStr = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

async function run() {
  await ensureSchemaApplied();
  const tag = `period-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const mkUser = async (email, name) => (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${name}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const owner = await mkUser(`${tag}-owner@example.com`, 'Olive Owner');
  const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Glow Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${ws}, 'Glow Studio', ${`${tag}-glow`})`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, payment_provider)
    VALUES (${ws}, ${`acct_${tag}`}, 'complete', 'stripe')`;

  // A client with a saved card, a monthly $100 series, and the client's own
  // approval given through the portal (the real flow, nothing inserted by hand).
  let n = 0;
  async function approvedSeries(label) {
    n += 1;
    const email = `${tag}-client${n}@example.com`;
    const user = await mkUser(email, `Casey ${label}`);
    const client = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id, stripe_customer_id, payment_method_id, payment_method_brand, payment_method_last4)
      VALUES (${ws}, ${`Casey ${label}`}, ${email}, 'active', ${user}, ${`cus_period_${n}`}, ${`pm_period_${n}`}, 'visa', '4242') RETURNING id`).rows[0].id;
    const series = (await sql`
      INSERT INTO recurring_invoices (workspace_id, name, client_id, client_name, client_email, items, tax_rate, discount, cadence, next_run_at, status, auto_send, currency)
      VALUES (${ws}, ${`Coaching ${label}`}, ${client}, ${`Casey ${label}`}, ${email},
              ${JSON.stringify([{ id: 'li1', description: 'Monthly coaching', quantity: 1, rate: 100 }])}::jsonb, 0, 0, 'monthly', CURRENT_DATE + 20, 'active', true, 'USD')
      RETURNING id`).rows[0].id;
    let r = await call(ownerAutopay, { userId: owner, body: { id: series, action: 'request' } });
    if (r.statusCode !== 200) throw new Error(`request failed: ${r.statusCode} ${JSON.stringify(r.body)}`);
    r = await call(meAutopay, { method: 'GET', userId: user });
    const pending = (r.body.agreements || []).find((a) => a.status === 'requested');
    r = await call(meAutopay, { userId: user, body: { action: 'authorize', agreementId: pending.id, agree: true } });
    if (r.statusCode !== 200) throw new Error(`authorize failed: ${r.statusCode} ${JSON.stringify(r.body)}`);
    const ag = (await sql`SELECT * FROM autopay_agreements WHERE id = ${pending.id}`).rows[0];
    return { series, client, user, email, agreementId: pending.id, terms: ag.consent_text, customer: `cus_period_${n}` };
  }
  const invoicesOf = async (sid) => (await sql`SELECT * FROM invoices WHERE recurring_invoice_id = ${sid} ORDER BY issue_date ASC, created_at ASC`).rows;
  const agreement = async (id) => (await sql`SELECT status, ended_reason, cadence FROM autopay_agreements WHERE id = ${id}`).rows[0];
  const chargesFor = (s) => charges.filter((c) => c.customer === s.customer);
  // As if this much time had passed since the approval was last used.
  const age = (agreementId, days) => sql`UPDATE autopay_agreements SET period_claimed_at = period_claimed_at - (${String(days)} || ' days')::interval WHERE id = ${agreementId}`;

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[1] the client approves monthly autopay; the first month charges once');
  const A = await approvedSeries('A');
  assert(/every month/.test(A.terms) && /\$100\.00/.test(A.terms), `the words the client agreed to: every month, $100.00`);
  await sql`UPDATE recurring_invoices SET next_run_at = CURRENT_DATE WHERE id = ${A.series}`;
  let r = await cron();
  await settle();
  assert(r.statusCode === 200, `the nightly job ran (${r.statusCode})`);
  assert(chargesFor(A).length === 1 && chargesFor(A)[0].amount === 10000, `one charge of $100.00 (got ${chargesFor(A).length})`);
  const firstA = await invoicesOf(A.series);
  assert(firstA.length === 1 && firstA[0].status === 'paid', `one invoice issued, and paid (${firstA[0]?.status})`);

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[2] the hole: the owner makes it weekly and starts it 8 weeks back');
  const before = chargesFor(A).length;
  outbound.emails.length = 0;
  r = await call(seriesHandler, { method: 'PATCH', userId: owner, query: { id: A.series }, body: { cadence: 'weekly', nextRunAt: dayStr(-56) } });
  assert(r.statusCode === 200, `the owner's edit is accepted (${r.statusCode})`);
  r = await cron();
  await settle();
  const minted = (await invoicesOf(A.series)).length - 1;
  const taken = chargesFor(A).length - before;
  console.log(`      invoices issued that night: ${minted}; automatic charges that night: ${taken} ($${(chargesFor(A).slice(before).reduce((s, c) => s + c.amount, 0) / 100).toFixed(2)})`);
  assert(minted >= 8, `the job issues the missed weeks' invoices (${minted})`);
  assert(taken === 0, `NOT ONE of them is charged to the card (charged ${taken} times)`);
  let ag = await agreement(A.agreementId);
  assert(ag.status === 'ended' && ag.ended_reason === 'schedule_changed', `changing how often it bills ended the approval (${ag.status}, ${ag.ended_reason})`);
  const offMail = outbound.emails.find((m) => /Automatic payments turned off/.test(m.subject || '') && (m.to || []).includes(A.email));
  assert(!!offMail && /how often/.test(offMail.html || '') && /will not be charged automatically/.test(offMail.html || ''), 'the client is told autopay is off, and why');
  const ownerNote = (await sql`SELECT title, body FROM notifications WHERE user_id = ${owner} AND title = 'Autopay turned off' ORDER BY created_at DESC LIMIT 1`).rows[0];
  assert(!!ownerNote && /approve/.test(ownerNote.body || ''), `the owner is told the client has to approve again (${ownerNote?.body || 'no notice'})`);
  const openOnes = (await invoicesOf(A.series)).filter((i) => i.id !== firstA[0].id);
  assert(openOnes.length === minted && openOnes.every((i) => i.status === 'sent' && Number(i.paid_amount || 0) === 0), 'the invoices go out with a pay link instead, unpaid');
  r = await call(seriesHandler, { method: 'GET', userId: owner, query: { id: A.series } });
  assert(r.body.schedule.autopay?.state !== 'on', `the series no longer shows autopay as on (${r.body.schedule.autopay?.state})`);

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[3] same cadence, start date moved 3 months back');
  const B = await approvedSeries('B');
  r = await call(seriesHandler, { method: 'PATCH', userId: owner, query: { id: B.series }, body: { nextRunAt: dayStr(-92) } });
  assert(r.statusCode === 200, 'the edit is accepted');
  r = await cron();
  await settle();
  let invs = await invoicesOf(B.series);
  console.log(`      invoices issued that night: ${invs.length}; automatic charges: ${chargesFor(B).length}`);
  assert(invs.length >= 3, `the missed months are issued (${invs.length})`);
  assert(chargesFor(B).length === 1, `one automatic charge for the night, not one per invoice (got ${chargesFor(B).length})`);
  const skipped = invs.filter((i) => i.autopay_status === 'skipped');
  assert(skipped.length === invs.length - 1 && skipped.every((i) => i.autopay_skip_reason === 'too_soon' && i.status === 'sent'),
    `the others are sent to pay by link, marked "too soon" (${skipped.map((i) => i.autopay_skip_reason).join(', ') || 'none skipped'})`);
  assert((await agreement(B.agreementId)).status === 'active', 'the approval itself stays: the cadence is what the client agreed to');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[4] the schedule changed some other way while the approval stayed active');
  const C = await approvedSeries('C');
  // Not through the owner's edit: any path that leaves an active monthly
  // approval on a series that now bills weekly.
  await sql`UPDATE recurring_invoices SET cadence = 'weekly', next_run_at = CURRENT_DATE - 28 WHERE id = ${C.series}`;
  r = await cron();
  await settle();
  invs = await invoicesOf(C.series);
  assert(invs.length >= 4 && chargesFor(C).length === 0, `nothing is charged on a weekly series under a monthly approval (${chargesFor(C).length} charges, ${invs.length} invoices)`);
  assert(invs.every((i) => i.autopay_status === 'skipped' && i.autopay_skip_reason === 'schedule_changed'), 'each invoice says why: the schedule changed');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[5] two invoices of one series charged at the same moment');
  const D = await approvedSeries('D');
  const mkInvoice = async (num) => (await sql`
    INSERT INTO invoices (workspace_id, number, client_id, client_name, client_email, issue_date, due_date, items, tax_rate, discount, currency, status, activity, recurring_invoice_id)
    VALUES (${ws}, ${num}, ${D.client}, 'Casey D', ${D.email}, CURRENT_DATE, CURRENT_DATE + 14,
            ${JSON.stringify([{ id: 'li1', description: 'Monthly coaching', quantity: 1, rate: 100 }])}::jsonb, 0, 0, 'USD', 'draft', '[]'::jsonb, ${D.series})
    RETURNING id`).rows[0].id;
  const d1 = await mkInvoice(`INV-${tag}-d1`);
  const d2 = await mkInvoice(`INV-${tag}-d2`);
  const both = await Promise.all([
    chargeInvoiceAutopay({ workspaceId: ws, invoiceId: d1 }),
    chargeInvoiceAutopay({ workspaceId: ws, invoiceId: d2 }),
  ]);
  await settle();
  assert(chargesFor(D).length === 1, `one charge between them (got ${chargesFor(D).length}; outcomes ${both.map((b) => b.outcome + (b.reason ? `:${b.reason}` : '')).join(', ')})`);
  const dRows = (await sql`SELECT id, autopay_status, autopay_attempts, autopay_skip_reason FROM invoices WHERE id = ANY(${[d1, d2]}::uuid[])`).rows;
  const loser = dRows.find((x) => x.autopay_status === 'skipped');
  assert(!!loser && loser.autopay_skip_reason === 'too_soon' && loser.autopay_attempts === 0, 'the other is left unpaid, marked "too soon", with no attempt counted');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[6] an ordinary next month still charges, and so does a retry');
  // A month later for series B (whose approval is still active).
  await age(B.agreementId, 31);
  await sql`UPDATE recurring_invoices SET next_run_at = CURRENT_DATE WHERE id = ${B.series}`;
  const bBefore = chargesFor(B).length;
  r = await cron();
  await settle();
  assert(chargesFor(B).length === bBefore + 1, `next month's invoice is charged as usual (${chargesFor(B).length - bBefore} new charge)`);
  // February: 28 days after the last charge is still "next month".
  await age(B.agreementId, 28);
  await sql`UPDATE recurring_invoices SET next_run_at = CURRENT_DATE WHERE id = ${B.series}`;
  await cron();
  await settle();
  assert(chargesFor(B).length === bBefore + 2, `a 28 day month is charged too (${chargesFor(B).length - bBefore - 1} new charge)`);
  // A declined charge keeps its one retry, even though it is the same period.
  const E = await approvedSeries('E');
  chargeMode = 'decline';
  await sql`UPDATE recurring_invoices SET next_run_at = CURRENT_DATE WHERE id = ${E.series}`;
  await cron();
  await settle();
  const eInv = (await invoicesOf(E.series))[0];
  assert(chargesFor(E).length === 1 && eInv.autopay_status === 'retry_scheduled', `a declined charge is scheduled for its retry (${eInv.autopay_status})`);
  chargeMode = 'succeed';
  await sql`UPDATE invoices SET autopay_retry_at = NOW() - INTERVAL '1 minute' WHERE id = ${eInv.id}`;
  const retry = await chargeInvoiceAutopay({ workspaceId: ws, invoiceId: eInv.id, retry: true });
  await settle();
  assert(retry.outcome === 'succeeded' && chargesFor(E).length === 2, `the retry of the same invoice goes through (${retry.outcome}${retry.reason ? `: ${retry.reason}` : ''})`);

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[7] words');
  const lines = [skipWords('too_soon'), skipWords('schedule_changed')];
  assert(lines.every((l) => l && l !== 'autopay could not run'), `both reasons have their own plain words ("${lines[0]}" / "${lines[1]}")`);
  assert(/^Not charged automatically: /.test(invoiceAutopayLine({ status: 'sent', autopayStatus: 'skipped', autopaySkipReason: 'too_soon' }) || ''), 'the invoice line reads as a sentence');
  assert(![...lines, offMail?.html || '', ownerNote?.body || ''].some((t) => /[\u2013\u2014]/.test(t)), 'no em or en dashes');

  // ── cleanup ──────────────────────────────────────────────────────
  outbound.answer('api.stripe.com', null);
  await sql`DELETE FROM workspaces WHERE id = ${ws}`.catch(() => {});
  await sql`DELETE FROM users WHERE email LIKE ${`${tag}-%`}`.catch(() => {});

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((e) => { console.error(e); process.exit(1); });
