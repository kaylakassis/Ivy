// A client's messages to a business: no flooding the owner, no using up
// the business's email allowance, and no staff details in what the client
// is sent back.
//
// Every message a client sent emailed the owner, with no limit on how many
// a person could send. About a thousand of them filled the owner's inbox
// and used up the business's daily email allowance, so its booking emails
// stopped until midnight. And each message came back to the client with the
// business's private bookkeeping (which helper wrote it, their name and
// ids).
//
//   [1] a burst: every message arrives, the owner gets ONE email
//   [2] those emails are not counted against the business's allowance
//   [3] a few minutes later the next message emails again
//   [4] one person can only send so many a minute and an hour
//   [5] what the client is sent back carries no staff names or ids
//
// Run: node --import ./tests/bootstrap.mjs ./tests/portal-message-flood.test.mjs
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { sendEmailToClient } from '../api/_lib/email.js';
import * as usage from '../api/_lib/usageCounters.js';
import { outbound } from './_lib/outbound.mjs';
import meThread from '../api/me/threads/[id].js';
import ownerThread from '../api/messages/[id].js';

const { getTodayCount } = usage;
const INBOUND_NOTICE_EMAIL_CAP_PER_DAY = usage.INBOUND_NOTICE_EMAIL_CAP_PER_DAY ?? 200;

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

async function person(label) {
  const email = `pmf-${label}-${S}@example.com`;
  const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  return { id, email, cookie: `ivy_session=${signSession(id)}` };
}

async function run() {
  await ensureSchemaApplied();

  const owner = await person('owner');
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner.id}, 'Flood Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  async function clientWithThread(label) {
    const p = await person(label);
    const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id)
      VALUES (${wid}, ${label}, ${p.email}, 'active', ${p.id}) RETURNING id`).rows[0].id;
    const tid = (await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${wid}, ${cid}) RETURNING id`).rows[0].id;
    return { ...p, cid, tid };
  }
  const send = (c, text) => call(meThread, req({ method: 'POST', cookie: c.cookie, query: { id: c.tid }, body: { text } }));
  const ownerMail = () => outbound.emails.filter((m) => m.to.includes(owner.email) && /^New message from/.test(m.subject || ''));

  console.log('\n[1] a burst of messages');
  const ann = await clientWithThread('Ann');
  const codes = [];
  for (let i = 1; i <= 5; i++) codes.push((await send(ann, `message ${i}`)).statusCode);
  assert(codes.every((c) => c === 201), `all five are accepted (${codes.join(',')})`);
  const stored = (await sql`SELECT COUNT(*)::int AS n FROM messages WHERE thread_id = ${ann.tid} AND sender = 'client'`).rows[0].n;
  const t = (await sql`SELECT unread_biz, last_message_preview FROM message_threads WHERE id = ${ann.tid}`).rows[0];
  assert(stored === 5 && t.unread_biz === 5 && t.last_message_preview === 'message 5', 'all five are in the conversation at once, unread for the owner');
  assert(ownerMail().length === 1, `the owner gets one "new message" email for the burst (got ${ownerMail().length})`);
  assert(/message 1/.test(ownerMail()[0]?.html || ''), 'it is the email for the first message');

  console.log('\n[2] the business\'s own email allowance');
  assert(await getTodayCount(wid, 'email') === 0, `the burst used none of the business's daily allowance (used ${await getTodayCount(wid, 'email')})`);
  assert(await getTodayCount(wid, 'email-inbound') === 1, 'it is counted on its own');
  // Even with the "a client wrote" count used up, the business's own emails go out.
  const today = new Date().toISOString().slice(0, 10);
  await sql`UPDATE daily_usage_counters SET count = ${INBOUND_NOTICE_EMAIL_CAP_PER_DAY} WHERE workspace_id = ${wid} AND counter_key = 'email-inbound' AND day = ${today}::date`;
  const bea = await clientWithThread('Bea');
  const before = ownerMail().length;
  let r = await send(bea, 'hello from Bea');
  assert(r.statusCode === 201 && ownerMail().length === before, 'past that count a message still arrives, without an email');
  const out = await sendEmailToClient({ clientId: ann.cid, type: 'bookings', to: ann.email, subject: `Booking confirmed ${S}`, html: '<p>See you then</p>' });
  assert(out.sent === true && outbound.emails.some((m) => m.subject === `Booking confirmed ${S}`), 'a booking email from the business still goes out');
  assert(await getTodayCount(wid, 'email') === 1, 'and that one is what the allowance counts');

  console.log('\n[3] a few minutes later');
  await sql`UPDATE daily_usage_counters SET count = 1 WHERE workspace_id = ${wid} AND counter_key = 'email-inbound' AND day = ${today}::date`;
  await sql`UPDATE cooldowns SET until = NOW() - INTERVAL '1 second' WHERE key = ${`thread-owner-email:${ann.tid}`}`;
  const n3 = ownerMail().length;
  r = await send(ann, 'are you there?');
  assert(r.statusCode === 201 && ownerMail().length === n3 + 1, 'the next message emails the owner again');
  r = await send(ann, 'hello?');
  assert(r.statusCode === 201 && ownerMail().length === n3 + 1, 'and the one right after it does not');
  const cal = await clientWithThread('Cal');
  r = await send(cal, 'first from Cal');
  assert(r.statusCode === 201 && ownerMail().length === n3 + 2, 'another client\'s first message is emailed straight away (the wait is per conversation)');

  console.log('\n[4] how many one person can send');
  const dan = await clientWithThread('Dan');
  const burst = [];
  for (let i = 1; i <= 21; i++) burst.push(await send(dan, `flood ${i}`));
  assert(burst.slice(0, 20).every((x) => x.statusCode === 201), 'twenty in a minute are fine');
  const refused = burst[20];
  assert(refused.statusCode === 429, `the twenty-first is refused (got ${refused.statusCode})`);
  assert(typeof refused.body?.error === 'string' && !/[\u2013\u2014]/.test(refused.body.error) && Number(refused.body?.retryAfterSeconds) > 0 && !!refused.headers['retry-after'], 'with a plain reason and when to try again');
  assert((await sql`SELECT COUNT(*)::int AS n FROM messages WHERE thread_id = ${dan.tid}`).rows[0].n === 20, 'the refused message is not stored');
  r = await send(cal, 'second from Cal');
  assert(r.statusCode === 201, 'someone else can still write');
  // A minute later Dan can write again...
  await sql`UPDATE rate_limits SET attempted_at = NOW() - INTERVAL '2 minutes' WHERE key = ${`portal-msg:0:user:${dan.id}`}`;
  r = await send(dan, 'back again');
  assert(r.statusCode === 201, 'a minute later the same person can write again');
  // ...until the hourly count is reached.
  await sql`INSERT INTO rate_limits (key, attempted_at) SELECT ${`portal-msg:1:user:${dan.id}`}, NOW() - INTERVAL '10 minutes' FROM generate_series(1, 200)`;
  await sql`UPDATE rate_limits SET attempted_at = NOW() - INTERVAL '2 minutes' WHERE key = ${`portal-msg:0:user:${dan.id}`}`;
  r = await send(dan, 'and again');
  assert(r.statusCode === 429, `two hundred in an hour is the limit (got ${r.statusCode})`);

  console.log('\n[5] what the client is sent back');
  const eve = await clientWithThread('Eve');
  const helperMeta = { channel: 'sms', sentBy: 'helper', helperStaffId: '7d0c1b5e-0000-4000-8000-000000000001', helperName: 'Harriet Helper', helperUserId: '7d0c1b5e-0000-4000-8000-000000000002' };
  await sql`INSERT INTO messages (thread_id, sender, text, meta) VALUES (${eve.tid}, 'biz', 'from a helper', ${JSON.stringify(helperMeta)}::jsonb)`;
  await sql`INSERT INTO messages (thread_id, sender, text, kind, meta) VALUES (${eve.tid}, 'system', 'a note', 'booking', ${JSON.stringify({ ip: '203.0.113.9', source: 'public-contact', staffName: 'Harriet Helper' })}::jsonb)`;
  r = await call(meThread, req({ method: 'GET', cookie: eve.cookie, query: { id: eve.tid } }));
  const seen = JSON.stringify(r.body?.messages || []);
  assert(r.statusCode === 200 && r.body.messages.length === 2, 'the client still gets both messages');
  assert(!/Harriet|helperStaffId|helperUserId|helperName|sentBy|203\.0\.113\.9|7d0c1b5e/.test(seen), 'with no staff name, staff id or address in them');
  assert(r.body.messages.every((m) => m.meta && typeof m.meta === 'object') && r.body.messages[0].meta.channel === 'sms', 'the reply keeps its shape (meta is still there, with the text marker)');
  assert(r.body.messages[0].text === 'from a helper' && r.body.messages[0].sender === 'biz' && r.body.messages[1].kind === 'booking', 'text, sender and kind are untouched');
  r = await send(eve, 'thanks');
  assert(r.statusCode === 201 && JSON.stringify(r.body?.message?.meta) === '{}', 'a sent message comes back the same way');
  r = await call(ownerThread, req({ method: 'GET', cookie: owner.cookie, query: { id: eve.tid } }));
  assert(r.statusCode === 200 && r.body?.messages?.[0]?.meta?.helperName === 'Harriet Helper', 'the owner still sees which helper wrote it');
}

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(() => {
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
