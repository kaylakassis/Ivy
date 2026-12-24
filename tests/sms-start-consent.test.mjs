// START / YES / UNSTOP texted to Ivy's number undoes a STOP and nothing
// more. It used to set SMS consent on EVERY client record with that
// number, in every business, whether or not that business had ever been
// given it, and swallowed the text: one "Yes" answering "Can you do 3pm?"
// opted the person in everywhere and the owner never saw the reply.
//
//   [1] "Yes" from a number that never opted out: no consent is created,
//       and the reply reaches the conversation
//   [2] START / UNSTOP with nothing to undo: no consent is created, and
//       it is not a message
//   [3] STOP blocks every record and remembers who had agreed
//   [4] START gives texting back only to the records that had it
//   [5] a STOP from before this change is undone the way it always was
//   [6] "Yes" after a STOP is the opt-in, not a message
//   [7] the older endpoint follows the same rule
//   [8] the client's own portal switch still lifts a STOP
//
// Run with:
//   node --import ./tests/bootstrap.mjs ./tests/sms-start-consent.test.mjs

process.env.IVY_TWILIO_AUTH_TOKEN ||= 'test-twilio-token';
process.env.IVY_TWILIO_ACCOUNT_SID ||= 'ACtest';
process.env.IVY_TWILIO_FROM_NUMBER ||= '+15550000000';

import fs from 'node:fs';
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import handler from '../api/webhooks/twilio/sms.js';
import legacy from '../api/sms/inbound.js';
import { recordSmsStop, recordSmsStart } from '../api/_lib/sms.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const HOST = 'localhost:5173';
function sign(url, params) {
  const data = Object.keys(params).sort().reduce((d, k) => d + k + (params[k] ?? ''), url);
  return crypto.createHmac('sha1', process.env.IVY_TWILIO_AUTH_TOKEN).update(data).digest('base64');
}
function mockRes() {
  return {
    statusCode: 200, body: '', headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s || this.body || ''; return this; },
  };
}
let sid = 0;
async function post(h, path, params) {
  const withSid = { MessageSid: `SM${Date.now()}${++sid}${Math.random().toString(36).slice(2, 8)}`, ...params };
  const raw = new URLSearchParams(withSid).toString();
  const res = mockRes();
  await h({
    method: 'POST', url: path, body: raw,
    headers: { 'x-twilio-signature': sign(`http://${HOST}${path}`, withSid), host: HOST, 'x-forwarded-proto': 'http' },
  }, res);
  return res;
}
const inbound = (params) => post(handler, '/api/webhooks/twilio/sms', params);
const inboundLegacy = (params) => post(legacy, '/api/sms/inbound', params);

async function run() {
  await ensureSchemaApplied();
  const tag = `smsstart-${Date.now()}`;
  // A number nobody else in the test database has.
  const digits = `555${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
  const phone = `+1${digits}`;
  const mk = async (label, consent) => {
    const uid = (await sql`INSERT INTO users (email, password_hash, terms_version, terms_accepted_at)
      VALUES (${`${tag}-${label}@example.com`}, 'x', '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const wid = (await sql`INSERT INTO workspaces (owner_id) VALUES (${uid}) RETURNING id`).rows[0].id;
    const cid = (await sql`INSERT INTO clients (workspace_id, name, phone, sms_consent_at)
      VALUES (${wid}, ${`Client at ${label}`}, ${phone}, ${consent ? new Date().toISOString() : null}) RETURNING id`).rows[0].id;
    return { uid, wid, cid };
  };
  // A: the client agreed to texts from this business. B: same person, a
  // business that was never given consent.
  const A = await mk('a', true);
  const B = await mk('b', false);
  const row = async (x) => (await sql`SELECT sms_consent_at, sms_stopped_at, sms_stop_had_consent FROM clients WHERE id = ${x.cid}`).rows[0];
  const messages = async () => (await sql`
    SELECT m.text FROM messages m JOIN message_threads t ON t.id = m.thread_id
     WHERE t.client_id IN (${A.cid}, ${B.cid}) ORDER BY m.created_at`).rows.map((r) => r.text);

  console.log('\n[1] "Yes" from a number that never opted out');
  let res = await inbound({ From: phone, To: '+15550000000', Body: 'Yes' });
  assert(res.statusCode === 200, 'acked');
  assert((await row(B)).sms_consent_at == null, 'the business that was never given consent still has none');
  assert((await row(A)).sms_consent_at != null && (await row(A)).sms_stopped_at == null, 'the business that had consent is unchanged');
  let msgs = await messages();
  assert(msgs.length === 1 && msgs[0] === 'Yes', `the reply reached the conversation (${JSON.stringify(msgs)})`);

  console.log('\n[2] START / UNSTOP with nothing to undo');
  await inbound({ From: phone, To: '+15550000000', Body: 'START' });
  await inbound({ From: phone, To: '+15550000000', Body: 'unstop' });
  assert((await row(B)).sms_consent_at == null, 'START and UNSTOP create no consent either');
  msgs = await messages();
  assert(msgs.length === 1, 'START and UNSTOP are never treated as a message');

  console.log('\n[3] STOP blocks every record and remembers who had agreed');
  await inbound({ From: phone, To: '+15550000000', Body: 'STOP' });
  let a = await row(A); let b = await row(B);
  assert(a.sms_consent_at == null && a.sms_stopped_at != null, 'A: consent cleared and marked stopped');
  assert(b.sms_consent_at == null && b.sms_stopped_at != null, 'B: marked stopped too (one number, one opt-out)');
  assert(a.sms_stop_had_consent === true && b.sms_stop_had_consent === false, 'each record remembers whether it had agreed');
  await inbound({ From: phone, To: '+15550000000', Body: 'STOP' });
  a = await row(A);
  assert(a.sms_stop_had_consent === true, 'a second STOP does not overwrite that');

  console.log('\n[4] START gives texting back only to the records that had it');
  res = await inbound({ From: phone, To: '+15550000000', Body: 'START' });
  a = await row(A); b = await row(B);
  assert(a.sms_consent_at != null && a.sms_stopped_at == null, 'A can be texted again');
  assert(b.sms_consent_at == null, 'B was not opted in by somebody else\'s STOP and START');
  assert(b.sms_stopped_at == null, 'B is no longer marked stopped (its owner can ask for consent in the normal way)');
  assert(a.sms_stop_had_consent == null && b.sms_stop_had_consent == null, 'the memory is cleared');
  assert((await messages()).length === 1, 'neither keyword became a message');

  console.log('\n[5] a STOP from before this change is undone the way it always was');
  await sql`UPDATE clients SET sms_consent_at = NULL, sms_stopped_at = NOW(), sms_stop_had_consent = NULL WHERE id = ${A.cid}`;
  await inbound({ From: phone, To: '+15550000000', Body: 'START' });
  a = await row(A); b = await row(B);
  assert(a.sms_consent_at != null && a.sms_stopped_at == null, 'the stopped record is opted back in');
  assert(b.sms_consent_at == null, 'the record that was not stopped is untouched');

  console.log('\n[6] "Yes" after a STOP is the opt-in, not a message');
  await inbound({ From: phone, To: '+15550000000', Body: 'stop' });
  const before = (await messages()).length;
  await inbound({ From: phone, To: '+15550000000', Body: ' yes ' });
  a = await row(A);
  assert(a.sms_consent_at != null && a.sms_stopped_at == null, 'YES undid the STOP');
  assert((await messages()).length === before, 'and was not put in the conversation');
  assert((await row(B)).sms_consent_at == null, 'still no consent at the other business');

  console.log('\n[7] the older endpoint follows the same rule');
  res = await inboundLegacy({ From: phone, To: '+15550000000', Body: 'START' });
  assert(res.statusCode === 200 && res.body?.ignored === 'nothing to undo', `START with nothing to undo changes nothing (${JSON.stringify(res.body)})`);
  assert((await row(B)).sms_consent_at == null, 'no consent created');
  res = await inboundLegacy({ From: phone, To: '+15550000000', Body: 'STOP' });
  assert(res.body?.action === 'opt-out' && (await row(A)).sms_stopped_at != null && (await row(B)).sms_stopped_at != null, 'STOP blocks both');
  res = await inboundLegacy({ From: phone, To: '+15550000000', Body: 'YES' });
  assert(res.body?.action === 'opt-in', 'YES after STOP is an opt-in');
  assert((await row(A)).sms_consent_at != null && (await row(B)).sms_consent_at == null, 'only the record that had agreed is opted back in');

  console.log('\n[8] the helpers and the portal switch');
  assert((await recordSmsStart(digits)) === 0, 'recordSmsStart reports 0 when nothing was stopped');
  assert((await recordSmsStop(digits)) === 2, 'recordSmsStop reports how many records it blocked');
  assert((await recordSmsStart(digits)) === 2, 'recordSmsStart reports how many it lifted');
  const prefs = fs.readFileSync(new URL('../api/me/sms-preferences.js', import.meta.url), 'utf8');
  assert(/sms_stopped_at = NULL/.test(prefs) && /sms_stop_had_consent = NULL/.test(prefs), 'the client\'s own switch lifts a STOP and clears the memory');
  for (const f of ['../api/webhooks/twilio/sms.js', '../api/sms/inbound.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert(!/SET sms_consent_at = NOW\(\)/.test(src), `${f.split('/').slice(-2).join('/')} no longer sets consent on every matching record`);
  }

  // Cleanup.
  for (const x of [A, B]) {
    await sql`DELETE FROM messages WHERE thread_id IN (SELECT id FROM message_threads WHERE workspace_id = ${x.wid})`;
    await sql`DELETE FROM message_threads WHERE workspace_id = ${x.wid}`;
    await sql`DELETE FROM clients WHERE workspace_id = ${x.wid}`;
    await sql`DELETE FROM workspaces WHERE id = ${x.wid}`;
    await sql`DELETE FROM users WHERE id = ${x.uid}`;
  }

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
