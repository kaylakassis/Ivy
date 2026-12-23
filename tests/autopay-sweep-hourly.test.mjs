// An automatic payment whose answer was lost is followed up within the hour.
//
// When an automatic invoice payment times out, Ivy does not know whether
// the client was charged. It asks again later with the same key, and the
// payment provider answers with the original result. The provider only
// remembers a key for 24 hours and Ivy stops asking after 20, but the
// follow-up ran once a day: a charge made just after the daily run waited
// almost a full day and was then too old to look up. The client could
// have been charged with the invoice still unpaid in Ivy.
//
//   [1] the follow-up is its own hourly job, protected like every other
//   [2] a charge that went through two hours ago with its answer lost is
//       found by the hourly job: invoice paid, the card not charged again
//   [3] one that is only a few minutes old is left alone for now
//   [4] one that is already too old is handed to the owner to check (as
//       before; the hourly run is what keeps charges from getting there)
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/autopay-sweep-hourly.test.mjs
import { readFileSync } from 'node:fs';
process.env.STRIPE_SECRET_KEY = 'sk_test_sweep';
process.env.CRON_SECRET = 'cron-sweep-test';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import sweepJob from '../api/cron/autopay-sweep.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();

// ── The payment provider: remembers each key's first answer ───────────
const remembered = new Map();
const newCharges = [];
const asks = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!/api\.stripe\.com/.test(u)) return json({ id: 'em' });
  if (/\/v1\/payment_intents$/.test(u) && init.method === 'POST') {
    const key = init.headers?.['Idempotency-Key'];
    const p = new URLSearchParams(String(init.body));
    asks.push({ key, invoice: p.get('metadata[invoice_id]') });
    if (remembered.has(key)) return json(remembered.get(key));
    const pi = { id: `pi_sweep_new_${newCharges.length + 1}`, status: 'succeeded', amount: Number(p.get('amount')), amount_received: Number(p.get('amount')), currency: 'usd',
      payment_method_types: ['card'], metadata: { invoice_id: p.get('metadata[invoice_id]'), workspace_id: p.get('metadata[workspace_id]') } };
    newCharges.push(pi); remembered.set(key, pi);
    return json(pi);
  }
  return json({ id: 'x', data: [] });
};
function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
  };
}
async function runJob(auth = `Bearer ${process.env.CRON_SECRET}`) {
  const res = mkRes();
  await sweepJob({ method: 'GET', url: '/api/cron/autopay-sweep', query: {}, headers: { host: 'www.joinivy.ai', ...(auth ? { authorization: auth } : {}) } }, res);
  return res;
}

const users = [];
async function run() {
  await ensureSchemaApplied();
  try {
    const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${`aps-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    users.push(u);
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
      VALUES (${u}, 'Sweep Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
    const acct = `acct_aps_${S}`;
    await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, stripe_identity_state, payment_provider)
      VALUES (${wid}, ${acct}, 'complete', 'verified', 'stripe')`;
    const clientId = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, 'Casey Client', ${`aps-client-${S}@example.com`}, 'active') RETURNING id`).rows[0].id;
    const agreement = (await sql`INSERT INTO autopay_agreements (workspace_id, client_id, status, authorized_at, consent_text, payment_method_id, stripe_customer_id, stripe_account, card_brand, card_last4, max_amount_cents, currency, series_name)
      VALUES (${wid}, ${clientId}, 'active', NOW(), 'I agree', 'pm_aps', 'cus_aps', ${acct}, 'visa', '4242', 50000, 'USD', 'Monthly retainer') RETURNING id`).rows[0].id;
    let n = 0;
    // An invoice whose automatic charge was sent `age` ago and never answered.
    const unanswered = async (age) => (await sql`
      INSERT INTO invoices (workspace_id, client_id, client_name, client_email, number, status, items, tax_rate, discount, currency, sent_at,
                            autopay_agreement_id, autopay_status, autopay_attempts, autopay_amount_cents, autopay_last_attempt_at, autopay_claimed_at)
      VALUES (${wid}, ${clientId}, 'Casey Client', ${`aps-client-${S}@example.com`}, ${`APS-${S}-${++n}`}, 'sent',
              ${JSON.stringify([{ id: 'li1', description: 'Retainer', quantity: 1, rate: 150 }])}::jsonb, 0, 0, 'USD', NOW(),
              ${agreement}, 'charging', 1, 15000, NOW() - ${age}::interval, NOW() - ${age}::interval)
      RETURNING id`).rows[0].id;
    const row = (id) => sql`SELECT status, paid_amount, autopay_status, autopay_failure_code, stripe_payment_intent FROM invoices WHERE id = ${id}`.then((r) => r.rows[0]);
    // What the provider did at the time: charged the card. Ivy never heard.
    const providerCharged = (invoiceId) => remembered.set(`ivy-autopay-${invoiceId}-a1`, {
      id: `pi_sweep_lost_${invoiceId.slice(0, 8)}`, status: 'succeeded', amount: 15000, amount_received: 15000, currency: 'usd', payment_method_types: ['card'],
      metadata: { invoice_id: invoiceId, workspace_id: wid } });

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] an hourly job of its own');
    const crons = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).crons;
    const mine = crons.find((c) => c.path === '/api/cron/autopay-sweep');
    assert(!!mine && /^\d{1,2} \* \* \* \*$/.test(mine.schedule), `scheduled every hour (${mine?.schedule})`);
    assert(crons.find((c) => c.path === '/api/cron/recurring-invoices')?.schedule === '0 8 * * *', 'the daily invoice job is unchanged');
    let r = await runJob(null);
    assert(r.statusCode === 401, 'it refuses a caller without the job secret');
    r = await runJob('Bearer wrong');
    assert(r.statusCode === 401, 'and one with the wrong secret');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] charged two hours ago, answer lost');
    const lost = await unanswered('2 hours');
    providerCharged(lost);
    const recent = await unanswered('5 minutes');
    providerCharged(recent);
    const stale = await unanswered('21 hours');
    r = await runJob();
    assert(r.statusCode === 200 && r.body.recovered >= 1, `the job ran (${r.statusCode} ${JSON.stringify(r.body)})`);
    const found = await row(lost);
    assert(found.status === 'paid' && Number(found.paid_amount) === 150 && found.autopay_status === 'succeeded', `the invoice is now paid, $150 (${JSON.stringify(found)})`);
    assert(found.stripe_payment_intent === `pi_sweep_lost_${lost.slice(0, 8)}`, 'against the charge that was already made');
    assert(newCharges.length === 0, 'and the card was not charged again');
    assert(asks.filter((a) => a.invoice === lost).every((a) => a.key === `ivy-autopay-${lost}-a1`), 'because the job asked with the same key as the first try');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] only five minutes old');
    assert((await row(recent)).autopay_status === 'charging' && asks.filter((a) => a.invoice === recent).length === 0, 'left alone for now (the first answer may still arrive)');
    await sql`UPDATE invoices SET autopay_last_attempt_at = NOW() - INTERVAL '70 minutes', autopay_claimed_at = NOW() - INTERVAL '70 minutes' WHERE id = ${recent}`;
    r = await runJob();
    assert((await row(recent)).status === 'paid' && newCharges.length === 0, 'an hour later the next run finds it, again without a second charge');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] already too old to look up');
    const old = await row(stale);
    assert(old.autopay_status === 'failed' && old.autopay_failure_code === 'needs_check' && old.status === 'sent' && asks.filter((a) => a.invoice === stale).length === 0, 'handed to the owner to check, and the card is not touched');
    r = await runJob();
    assert(r.statusCode === 200 && r.body.recovered === 0 && r.body.gaveUp === 0, 'a run with nothing waiting does nothing');
  } finally {
    for (const id of users) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
