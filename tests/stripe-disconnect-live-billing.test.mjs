// Disconnecting the payment account while clients are still being billed.
//
// A membership or a program subscription is a subscription that lives on
// the business's connected payment account. Disconnecting the account in
// Ivy did not stop it: the client kept being charged, while Ivy could no
// longer see the renewals or cancel the subscription for anyone.
//
//   [1] with live billing, a plain disconnect is refused, says what is
//       still running, and changes nothing
//   [2] confirming ends it properly: each subscription is cancelled at the
//       provider (right away, on the connected account), marked cancelled
//       here, automatic invoice payments are ended and the client is told,
//       and only then is the account disconnected
//   [3] if the provider cannot cancel one, the account stays connected and
//       can be tried again
//   [4] with nothing live, disconnecting works in one step as before
//   [5] another business's memberships are never counted or cancelled
//   [7] every member and program subscriber whose billing is ended this
//       way is emailed, once, whether or not they pay invoices
//       automatically; a client is told even when the disconnect did not
//       finish, because theirs really has ended
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/stripe-disconnect-live-billing.test.mjs
process.env.STRIPE_SECRET_KEY = 'sk_test_disconnect';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { readFileSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import disconnect, { liveBillingSummary } from '../api/finance/stripe-disconnect.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const HOST = 'www.joinivy.ai';

const cancels = [];            // subscriptions cancelled at the provider
const emails = [];
const broken = new Set();      // subscriptions the provider fails to cancel
const gone = new Set();        // subscriptions that no longer exist there
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/api\.resend\.com/.test(u)) { try { emails.push(JSON.parse(String(init.body))); } catch { emails.push({}); } return json({ id: 'em' }); }
  const m = u.match(/\/v1\/subscriptions\/([^/?]+)$/);
  if (m && init.method === 'DELETE') {
    const id = decodeURIComponent(m[1]);
    if (broken.has(id)) return json({ error: { message: 'Something went wrong on our end.' } }, 500);
    if (gone.has(id)) return json({ error: { code: 'resource_missing', message: 'No such subscription' } }, 404);
    cancels.push({ id, acct: init.headers?.['Stripe-Account'] || null });
    return json({ id, status: 'canceled' });
  }
  if (m && init.method === 'POST') { cancels.push({ id: decodeURIComponent(m[1]), acct: init.headers?.['Stripe-Account'] || null, atPeriodEnd: true }); return json({ id: m[1] }); }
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
async function post(biz, body = {}) {
  const res = mkRes();
  await disconnect({ method: 'POST', url: '/api/finance/stripe-disconnect', query: {}, body,
    headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': '198.26.0.4', 'user-agent': 'DisconnectKit', cookie: biz.cookie } }, res);
  return res;
}

const users = [];
async function mkBiz(label) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`sdl-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(u);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const acct = `acct_sdl_${label}_${S}`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, stripe_identity_state, payment_provider)
    VALUES (${wid}, ${acct}, 'complete', 'verified', 'stripe')`;
  let n = 0;
  const client = (name) => sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, ${name}, ${`sdl-${label}-c${++n}-${S}@example.com`}, 'active') RETURNING id`.then((r) => r.rows[0].id);
  const member = async (sub, status = 'active') => {
    const cid = await client(`Member ${sub}`);
    return (await sql`INSERT INTO client_memberships (workspace_id, client_id, membership_name, price_cents, interval, status, stripe_subscription_id)
      VALUES (${wid}, ${cid}, 'Gold', 4900, 'month', ${status}, ${sub}) RETURNING id`).rows[0].id;
  };
  const programSub = async (sub) => {
    const cid = await client(`Learner ${sub}`);
    const pid = (await sql`INSERT INTO programs (workspace_id, title, price_cents, billing, status) VALUES (${wid}, 'Coaching', 9900, 'month', 'published') RETURNING id`).rows[0].id;
    return (await sql`INSERT INTO program_enrollments (program_id, workspace_id, client_id, source, status, price_cents, billing, stripe_subscription_id)
      VALUES (${pid}, ${wid}, ${cid}, 'subscription', 'active', 9900, 'month', ${sub}) RETURNING id`).rows[0].id;
  };
  const autopay = async () => {
    const cid = await client('Autopay Client');
    return (await sql`INSERT INTO autopay_agreements (workspace_id, client_id, status, authorized_at, consent_text, payment_method_id, stripe_customer_id, stripe_account, card_brand, card_last4, series_name)
      VALUES (${wid}, ${cid}, 'active', NOW(), 'I agree', 'pm_x', 'cus_x', ${acct}, 'visa', '4242', 'Monthly retainer') RETURNING id`).rows[0].id;
  };
  return { wid, acct, cookie: `ivy_session=${signSession(u)}`, member, programSub, autopay };
}
const connected = async (wid) => !!(await sql`SELECT stripe_connect_user_id FROM finance_settings WHERE workspace_id = ${wid}`).rows[0]?.stripe_connect_user_id;
const memberStatus = (id) => sql`SELECT status, cancelled_at FROM client_memberships WHERE id = ${id}`.then((r) => r.rows[0]);
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const emailOf = (table, id) => sql.query(`SELECT c.email, c.name FROM ${table} t JOIN clients c ON c.id = t.client_id WHERE t.id = $1`, [id]).then((r) => r.rows[0].email);
const sentTo = (addr) => emails.filter((e) => [].concat(e.to || []).includes(addr));
const endedNote = (addr) => sentTo(addr).filter((e) => /has ended/.test(e.subject || ''));

async function run() {
  await ensureSchemaApplied();
  try {
    const A = await mkBiz('a');
    const B = await mkBiz('b');
    const m1 = await A.member(`sub_m1_${S}`);
    const m2 = await A.member(`sub_m2_${S}`, 'past_due');
    const old = await A.member(`sub_old_${S}`, 'cancelled');
    const p1 = await A.programSub(`sub_p1_${S}`);
    const ap = await A.autopay();
    const asked = (await sql`INSERT INTO autopay_agreements (workspace_id, status, series_name) VALUES (${A.wid}, 'requested', 'Not answered yet') RETURNING id`).rows[0].id;
    const theirs = await B.member(`sub_b1_${S}`);
    await sql`INSERT INTO calendar_settings (workspace_id, biz_name) VALUES (${A.wid}, 'Alder Studio')
              ON CONFLICT (workspace_id) DO UPDATE SET biz_name = EXCLUDED.biz_name`;

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] a plain disconnect with clients still billing');
    let r = await post(A);
    assert(r.statusCode === 409 && r.body?.code === 'live_billing', `refused (${r.statusCode})`);
    assert(r.body.live.memberships === 2 && r.body.live.programs === 1 && r.body.live.autopay === 1, `says what is running: ${JSON.stringify(r.body.live)}`);
    assert(/2 memberships, 1 program subscription and 1 automatic invoice payment/.test(r.body.error) && !/[—–]/.test(r.body.error), `in plain words (${r.body.error.slice(0, 120)}...)`);
    assert(await connected(A.wid) && cancels.length === 0 && (await memberStatus(m1)).status === 'active', 'nothing is changed: still connected, nothing cancelled');
    r = await post(A, { endLiveBilling: 'yes' });
    assert(r.statusCode === 409 && cancels.length === 0, 'only an explicit yes goes ahead');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] the provider cannot cancel one of them');
    broken.add(`sub_m2_${S}`);
    emails.length = 0;
    r = await post(A, { endLiveBilling: true });
    assert(r.statusCode === 502 && r.body?.code === 'live_billing_cancel_failed' && r.body.failed === 1, `the disconnect does not happen (${r.statusCode})`);
    assert(await connected(A.wid), 'the account is still connected, so it can be tried again');
    assert((await memberStatus(m2)).status === 'past_due', 'the one that could not be cancelled is still shown as billing');
    assert((await sql`SELECT status FROM autopay_agreements WHERE id = ${ap}`).rows[0].status === 'active', 'automatic invoice payments are not ended yet');
    const [m1Mail, m2Mail, p1Mail] = [await emailOf('client_memberships', m1), await emailOf('client_memberships', m2), await emailOf('program_enrollments', p1)];
    assert((await memberStatus(m1)).status === 'cancelled' && endedNote(m1Mail).length === 1, 'the member whose subscription was cancelled is told, even though the disconnect did not finish');
    assert(endedNote(p1Mail).length === 1 && /^Your subscription to Coaching with Alder Studio has ended$/.test(endedNote(p1Mail)[0].subject), `so is the program subscriber (${endedNote(p1Mail)[0]?.subject})`);
    assert(endedNote(m2Mail).length === 0, 'the member who is still being billed is not told anything yet');
    broken.clear();
    const m3 = await A.member(`sub_m3_${S}`);
    const p2 = await A.programSub(`sub_p2_${S}`);
    const [m3Mail, p2Mail] = [await emailOf('client_memberships', m3), await emailOf('program_enrollments', p2)];

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] confirming ends the billing, then disconnects');
    gone.add(`sub_p2_${S}`);                          // already cancelled at the provider by hand
    r = await post(A, { endLiveBilling: true });
    assert(r.statusCode === 200 && r.body?.connected === false, `disconnected (${r.statusCode} ${JSON.stringify(r.body).slice(0, 100)})`);
    const ids = cancels.map((c) => c.id);
    assert(ids.includes(`sub_m1_${S}`) && ids.includes(`sub_m2_${S}`) && ids.includes(`sub_m3_${S}`), 'every live membership was cancelled at the provider');
    assert(ids.filter((x) => x === `sub_m1_${S}`).length === 1, 'one that was already cancelled on the first try is not cancelled again');
    assert(cancels.every((c) => c.acct === A.acct && !c.atPeriodEnd), "on this business's own account, effective right away");
    assert(!ids.includes(`sub_old_${S}`), 'a membership that had already ended was left alone');
    assert((await memberStatus(m1)).status === 'cancelled' && !!(await memberStatus(m1)).cancelled_at && (await memberStatus(m2)).status === 'cancelled', 'and are shown as cancelled here');
    assert((await sql`SELECT status FROM program_enrollments WHERE id = ${p2}`).rows[0].status === 'cancelled' && !ids.includes(`sub_p2_${S}`), 'a program subscription that was already gone at the provider is marked cancelled too');
    const agreement = (await sql`SELECT status, ended_by, ended_reason FROM autopay_agreements WHERE id = ${ap}`).rows[0];
    assert(agreement.status === 'ended' && agreement.ended_reason === 'payments_disconnected', 'automatic invoice payments are ended');
    assert((await sql`SELECT status FROM autopay_agreements WHERE id = ${asked}`).rows[0].status === 'requested', 'a request the client has not answered yet is left alone (no card behind it)');
    await settle();
    const note = emails.find((e) => /Automatic payments turned off/.test(e.subject || ''));
    assert(!!note && !/[—–]/.test(note.subject + note.html), 'and that client is told their card will not be charged automatically');
    assert(!(await connected(A.wid)), 'the account is disconnected');
    assert((await memberStatus(old)).status === 'cancelled', 'old records are untouched');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[7] every client whose billing ended is emailed');
    const m2Note = endedNote(m2Mail)[0];
    assert(endedNote(m2Mail).length === 1 && endedNote(m3Mail).length === 1 && endedNote(p2Mail).length === 1, 'each member and program subscriber cancelled by the disconnect gets one email');
    assert(endedNote(m1Mail).length === 1 && endedNote(p1Mail).length === 1, 'the two told on the first try are not emailed a second time');
    assert(/^Your Gold membership with Alder Studio has ended$/.test(m2Note?.subject || ''), `the subject says what ended and with whom (${m2Note?.subject})`);
    assert(/Alder Studio has stopped taking payments/.test(m2Note?.html || '') && /ended today/.test(m2Note.html) && /will not be charged for it again/.test(m2Note.html) && /<strong>Gold<\/strong> membership/.test(m2Note.html), 'it says the membership ended today and the card will not be charged again');
    assert(emails.filter((e) => /has ended/.test(e.subject || '')).every((e) => !/[—–]/.test(e.subject + e.html) && !/claude|anthropic/i.test(e.subject + e.html)), 'no long dashes, and nothing about how the app is built');
    assert(!sentTo(m2Mail).some((e) => /Automatic payments turned off/.test(e.subject || '')), 'a member who never set up automatic invoice payments is still told (with the membership email, not the autopay one)');
    assert((await sql`SELECT email FROM clients WHERE workspace_id = ${B.wid}`).rows.every((c) => sentTo(c.email).length === 0), "another business's clients hear nothing");
    const { renderClientSubscriptionEnded } = await import('../api/_lib/clientSubscriptionNotify.js');
    const bare = renderClientSubscriptionEnded({ business: '', firstName: '', kind: 'membership', label: '', branding: {} });
    assert(bare.subject === 'Your membership has ended' && /Hi there/.test(bare.html) && /Your provider has stopped taking payments through the account that billed your membership/.test(bare.html) && /reach your provider/.test(bare.html), `reads properly when the business name and tier are missing (${bare.subject})`);
    const tricky = renderClientSubscriptionEnded({ business: 'A & B <Studio>', firstName: 'Jo', kind: 'program', label: '<b>Reset</b>', branding: {} });
    assert(!/<b>Reset<\/b>/.test(tricky.html) && /&lt;b&gt;Reset/.test(tricky.html) && /A &amp; B &lt;Studio&gt;/.test(tricky.html), 'names are escaped in the email');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] another business');
    assert((await memberStatus(theirs)).status === 'active' && await connected(B.wid) && !cancels.some((c) => c.id === `sub_b1_${S}`), "another business's membership and account were not touched");

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] nothing live');
    const C = await mkBiz('c');
    await C.member(`sub_c_old_${S}`, 'cancelled');
    const before = cancels.length;
    r = await post(C);
    assert(r.statusCode === 200 && r.body?.connected === false && !(await connected(C.wid)) && cancels.length === before, 'disconnects in one step, as before');
    r = await post(C);
    assert(r.statusCode === 200, 'disconnecting twice is harmless');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[6] the wording and the screen');
    assert(liveBillingSummary({ memberships: 1, programs: 0, autopay: 0 }) === '1 membership' && liveBillingSummary({ memberships: 0, programs: 2, autopay: 3 }) === '2 program subscriptions and 3 automatic invoice payments', 'counts read naturally');
    const screen = readFileSync(new URL('../src/features/finance/PaymentProviderCard.jsx', import.meta.url), 'utf8');
    assert(/code !== 'live_billing'/.test(screen) && /endLiveBilling: true/.test(screen) && /confirmAction\(\{\s*title: 'Clients are still being billed'/.test(screen), 'the screen asks before ending billing, and only then confirms');
    assert(/onError\?\.\(e\.message/.test(screen), 'and shows a failed disconnect instead of doing nothing');
    assert(/each of them will be emailed to say it has ended/.test(screen), 'the owner is told their clients will be emailed');
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
