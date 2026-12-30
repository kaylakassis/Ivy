// A business that has not paid yet can email and text far fewer people a
// day, and can only text numbers in its own country.
//
// Anyone can open a business account for free. It could add "clients" with
// any email address or phone number, tick "agreed to texts" itself, and
// send them its own wording: 1,000 emails and 200 texts a day from Ivy's
// address and number. A real new business still has to be able to invite
// and message its first clients, so it is not blocked: it gets a much
// smaller daily allowance until it has paid or put a card down.
//
//   [1] who counts as having paid, and the caps each gets
//   [2] email: the smaller cap is enforced; paying businesses keep theirs
//   [3] texts: the smaller cap, and own-country numbers only
//   [4] through the app: the owner's message screen and the usage card
//   [5] a brand-new business can still invite and text its first clients
//
// Run: node --import ./tests/bootstrap.mjs ./tests/unpaid-send-caps.test.mjs
process.env.APP_URL ||= 'https://www.joinivy.ai';
process.env.IVY_TWILIO_ACCOUNT_SID = 'ACunpaidcaps';
process.env.IVY_TWILIO_AUTH_TOKEN = 'unpaid-caps-token';
process.env.IVY_TWILIO_FROM_NUMBER = '+15550000000';
delete process.env.UNPAID_EMAIL_CAP_PER_DAY;
delete process.env.UNPAID_SMS_CAP_PER_DAY;
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { sendEmailToClient, sendEmailToUser } from '../api/_lib/email.js';
import { sendClientSms } from '../api/_lib/sms.js';
import * as usage from '../api/_lib/usageCounters.js';
import { outbound } from './_lib/outbound.mjs';
import ownerThread from '../api/messages/[id].js';
import clientsIndex from '../api/clients/index.js';
import usageHandler from '../api/me/usage.js';

// Before the fix these do not exist; the test then reports each check as
// failed instead of stopping at the import.
const dailyCapsFor = usage.dailyCapsFor || (async () => ({ email: usage.DEFAULT_EMAIL_CAP_PER_DAY, sms: usage.DEFAULT_SMS_CAP_PER_DAY, paid: true }));
const { getTodayCount } = usage;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const req = ({ method = 'GET', cookie, query = {}, body } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const today = new Date().toISOString().slice(0, 10);

// Texts that reached the provider.
const texted = [];
outbound.answer('api.twilio.com', (url, init) => {
  texted.push(new URLSearchParams(String(init?.body || '')).get('To'));
  return { status: 201, body: { sid: `SM${texted.length}`, status: 'queued' } };
});

let n = 0;
// A business in a given billing state. `cols` are workspaces columns.
async function business(label, cols = {}, userType = 'regular') {
  n += 1;
  const email = `usc-${label}-${S}@example.com`;
  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at, user_type)
    VALUES (${email}, 'x', ${label}, NOW(), '2026-05-05', NOW(), ${userType}) RETURNING id`).rows[0].id;
  // The state a new sign-up starts in: no plan, no trial.
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, trial_ends_at)
    VALUES (${owner}, ${label}, 'incomplete', NULL) RETURNING id`).rows[0].id;
  for (const [k, v] of Object.entries(cols)) {
    await sql.query(`UPDATE workspaces SET ${k} = $1 WHERE id = $2`, [v, wid]);
  }
  return { owner, wid, email, cookie: `ivy_session=${signSession(owner)}` };
}
async function client(biz, { phone = null, consent = false, label = 'c' } = {}) {
  n += 1;
  const email = `usc-${label}${n}-${S}@example.com`;
  const id = (await sql`INSERT INTO clients (workspace_id, name, email, phone, sms_consent_at, stage)
    VALUES (${biz.wid}, ${`Client ${n}`}, ${email}, ${phone}, ${consent ? new Date().toISOString() : null}, 'active') RETURNING id`).rows[0].id;
  return { id, email, phone };
}
const setCount = (wid, key, count) => sql`
  INSERT INTO daily_usage_counters (workspace_id, counter_key, day, count) VALUES (${wid}, ${key}, ${today}::date, ${count})
  ON CONFLICT (workspace_id, counter_key, day) DO UPDATE SET count = ${count}`;
const future = new Date(Date.now() + 20 * 86400000).toISOString();

async function run() {
  await ensureSchemaApplied();

  console.log('\n[1] who counts as having paid');
  const fresh = await business('fresh');                                   // just signed up
  const oldTrial = await business('oldtrial', { subscription_status: 'trialing', trial_ends_at: future }); // old no-card trial
  const active = await business('active', { subscription_status: 'active', subscription_period_end: future });
  const pastDue = await business('pastdue', { subscription_status: 'past_due' });
  const cardTrial = await business('cardtrial', { subscription_status: 'trialing', trial_ends_at: future, stripe_subscription_id: `sub_${S}` });
  const appleTrial = await business('appletrial', { subscription_status: 'trialing', trial_ends_at: future, subscription_source: 'apple' });
  const paidOnce = await business('paidonce', { subscription_status: 'cancelled', converted_at: new Date().toISOString() });
  const comped = await business('comped', { comp_until: future });
  const compOver = await business('compover', { comp_until: new Date(Date.now() - 86400000).toISOString() });
  const sponsored = await business('sponsored', {}, 'sponsored');
  const caps = async (b) => dailyCapsFor(b.wid);
  let c = await caps(fresh);
  assert(c.paid === false && c.email === 100 && c.sms === 20, `a new sign-up with no plan: 100 emails and 20 texts a day (got ${c.email}/${c.sms})`);
  c = await caps(oldTrial);
  assert(c.paid === false && c.email === 100 && c.sms === 20, `an old trial with no card: the same (got ${c.email}/${c.sms})`);
  c = await caps(compOver);
  assert(c.paid === false, 'complimentary access that has ended does not count');
  for (const [b, what] of [[active, 'a paid plan'], [pastDue, 'a plan whose card is being retried'], [cardTrial, 'a trial started with a card'], [appleTrial, 'a trial started in the App Store'], [paidOnce, 'a business that has paid before'], [comped, 'complimentary access'], [sponsored, 'a sponsored account']]) {
    c = await caps(b);
    assert(c.paid === true && c.email === 1000 && c.sms === 200, `${what}: 1,000 emails and 200 texts a day (got ${c.email}/${c.sms})`);
  }
  assert((await dailyCapsFor(null)).email === 1000, 'a send with no business attached is not narrowed');

  console.log('\n[2] email');
  const fc = await client(fresh);
  const mail = (b, cl, tag) => sendEmailToClient({ clientId: cl.id, type: 'messages', to: cl.email, subject: `${tag} ${S}`, html: '<p>hi</p>' });
  let out = await mail(fresh, fc, 'first');
  assert(out.sent === true, 'a new business can email a client');
  await setCount(fresh.wid, 'email', 99);
  out = await mail(fresh, fc, 'hundredth');
  assert(out.sent === true, 'the 100th email of the day goes out');
  out = await mail(fresh, fc, 'hundred-and-first');
  assert(out.sent === false && out.reason === 'workspace-quota-exceeded', `the 101st does not (sent=${out.sent}, reason=${out.reason})`);
  assert(!outbound.emails.some((m) => m.subject === `hundred-and-first ${S}`), 'nothing was handed to the email provider for it');
  out = await sendEmailToUser({ userId: fresh.owner, type: 'password_reset', to: fresh.email, subject: `reset ${S}`, html: '<p>reset</p>' });
  assert(out.sent === true, 'the owner\'s own password reset still goes out');
  const ac = await client(active);
  await setCount(active.wid, 'email', 500);
  out = await mail(active, ac, 'paying');
  assert(out.sent === true, 'a paying business at 500 emails keeps sending');
  await setCount(active.wid, 'email', 1000);
  out = await mail(active, ac, 'paying-over');
  assert(out.sent === false && out.reason === 'workspace-quota-exceeded', 'and still stops at 1,000');
  // Starting a plan lifts the cap the same day.
  await sql`UPDATE workspaces SET subscription_status = 'trialing', trial_ends_at = ${future}, stripe_subscription_id = ${`sub_up_${S}`} WHERE id = ${fresh.wid}`;
  out = await mail(fresh, fc, 'after-card');
  assert(out.sent === true, 'once the business starts its plan, the same day\'s emails flow again');
  await sql`UPDATE workspaces SET subscription_status = 'incomplete', trial_ends_at = NULL, stripe_subscription_id = NULL WHERE id = ${fresh.wid}`;

  console.log('\n[3] texts');
  const sms = (b, phone, body = 'See you at 3') => sendClientSms({ phone, consentAt: new Date().toISOString(), body, workspaceId: b.wid });
  texted.length = 0;
  out = await sms(fresh, '+14155550101');
  assert(out.ok === true && texted[0] === '+14155550101', 'a new business can text a number in its own country');
  out = await sms(fresh, '(415) 555-0102');
  assert(out.ok === true && texted[1] === '+14155550102', 'typed without a country code counts as its own country');
  const sentBefore = texted.length;
  const usedBefore = await getTodayCount(fresh.wid, 'sms');
  out = await sms(fresh, '+447700900123');
  assert(out.ok === false && texted.length === sentBefore, `a number in another country is not texted (ok=${out.ok})`);
  assert(typeof out.reason === 'string' && /countr/.test(out.reason) && !/[\u2013\u2014]/.test(out.reason), `with a plain reason ("${out.reason}")`);
  assert(await getTodayCount(fresh.wid, 'sms') === usedBefore, 'and it does not use up the day\'s texts');
  out = await sms(fresh, '+2348012345678');
  assert(out.ok === false && texted.length === sentBefore, 'nor is another one');
  out = await sms(active, '+447700900123');
  assert(out.ok === true && texted.at(-1) === '+447700900123', 'a paying business can text abroad as before');
  // A business based somewhere else texts its own country, not the US.
  const uk = await business('uk');
  await sql`INSERT INTO workspace_profile (workspace_id, location_country) VALUES (${uk.wid}, 'United Kingdom')
            ON CONFLICT (workspace_id) DO UPDATE SET location_state = NULL, location_country = 'United Kingdom'`;
  out = await sms(uk, '+447700900124');
  assert(out.ok === true, 'a new business in the United Kingdom can text a UK number');
  out = await sms(uk, '+14155550103');
  assert(out.ok === false, 'and not a US one');
  const tx = await business('texas');
  await sql`INSERT INTO workspace_profile (workspace_id, location_state, location_country) VALUES (${tx.wid}, 'TX', 'United States')
            ON CONFLICT (workspace_id) DO UPDATE SET location_state = 'TX', location_country = 'United States'`;
  out = await sms(tx, '+12145550104');
  assert(out.ok === true, 'a new business in Texas can text a US number');
  out = await sms(tx, '+33612345678');
  assert(out.ok === false, 'and not a French one');
  // The daily cap.
  await setCount(fresh.wid, 'sms', 19);
  out = await sms(fresh, '+14155550105');
  assert(out.ok === true, 'the 20th text of the day goes out');
  const sent20 = texted.length;
  out = await sms(fresh, '+14155550106');
  assert(out.ok === false && out.reason === 'workspace-quota-exceeded' && texted.length === sent20, `the 21st does not (reason=${out.reason})`);
  await setCount(active.wid, 'sms', 150);
  out = await sms(active, '+14155550107');
  assert(out.ok === true, 'a paying business at 150 texts keeps sending');
  await setCount(active.wid, 'sms', 200);
  out = await sms(active, '+14155550108');
  assert(out.ok === false && out.reason === 'workspace-quota-exceeded', 'and still stops at 200');

  console.log('\n[4] through the app');
  let r = await call(usageHandler, req({ cookie: fresh.cookie }));
  assert(r.statusCode === 200 && r.body?.email?.cap === 100 && r.body?.sms?.cap === 20, `the usage card shows a new business its real caps (${r.body?.email?.cap}/${r.body?.sms?.cap})`);
  r = await call(usageHandler, req({ cookie: active.cookie }));
  assert(r.statusCode === 200 && r.body?.email?.cap === 1000 && r.body?.sms?.cap === 200, 'and a paying business the usual ones');
  // A brand-new account adds a stranger abroad, ticks consent, and texts them.
  const mark = await business('mark');
  r = await call(clientsIndex, req({ method: 'POST', cookie: mark.cookie, body: { name: 'Stranger Abroad', phone: '+447700900199', smsConsent: true, sendInvite: false } }));
  assert(r.statusCode === 201, `a new business can add a client with a phone number (got ${r.statusCode})`);
  const strangerId = r.body?.client?.id;
  const tid = (await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${mark.wid}, ${strangerId}) RETURNING id`).rows[0].id;
  const before4 = texted.length;
  r = await call(ownerThread, req({ method: 'POST', cookie: mark.cookie, query: { id: tid }, body: { text: 'You have won a prize', channel: 'sms' } }));
  assert(r.statusCode === 201 && r.body?.smsSent === false && texted.length === before4, `the message is saved to the chat and no text goes out (status ${r.statusCode}, smsSent ${r.body?.smsSent})`);
  assert(/countr/.test(String(r.body?.smsReason || '')), `the owner is told why ("${r.body?.smsReason}")`);

  console.log('\n[5] a brand-new business and its first clients');
  const start = await business('starter');
  r = await call(clientsIndex, req({ method: 'POST', cookie: start.cookie, body: { name: 'First Client', email: `usc-first-${S}@example.com`, phone: '(415) 555-0110', smsConsent: true, sendInvite: true } }));
  assert(r.statusCode === 201 && r.body?.invite?.sent === true, `adding the first client sends the portal invite (status ${r.statusCode}, sent ${r.body?.invite?.sent})`);
  const firstId = r.body?.client?.id;
  const tid5 = (await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${start.wid}, ${firstId}) RETURNING id`).rows[0].id;
  const before5 = texted.length;
  r = await call(ownerThread, req({ method: 'POST', cookie: start.cookie, query: { id: tid5 }, body: { text: 'Welcome! See you Tuesday.', channel: 'sms' } }));
  assert(r.statusCode === 201 && r.body?.smsSent === true && texted.length === before5 + 1 && texted.at(-1) === '+14155550110', `and it can text them (smsSent ${r.body?.smsSent}, reason ${r.body?.smsReason})`);
  assert(outbound.emails.some((m) => m.to.includes(`usc-first-${S}@example.com`) && /New message from/.test(m.subject)), 'and the message is emailed to them too');
}

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(() => {
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
