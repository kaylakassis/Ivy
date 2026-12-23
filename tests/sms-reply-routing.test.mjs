// A client's text reply lands in the inbox of the business that texted them.
//
// Every business texts from the same shared numbers, and one person can be
// a client of several businesses. A reply used to go to whichever business
// had the most recent conversation of ANY kind with that phone number
// (email and in-app messages included), so a client answering the salon's
// reminder could land in the trainer's inbox: one business reading a
// message meant for another.
//
//   [1] the reply goes to the business that texted that number last, even
//       when another business has the more recent conversation
//   [2] when the other business texts later, the next reply goes to them
//   [3] only a text that really went out counts
//   [4] numbers with no recorded text keep the old rule, so nothing is lost
//   [5] STOP still applies to every business
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/sms-reply-routing.test.mjs
process.env.IVY_TWILIO_ACCOUNT_SID = 'ACtest';
process.env.IVY_TWILIO_AUTH_TOKEN = 'test-twilio-token';
process.env.IVY_TWILIO_FROM_NUMBER = '+15550000000';

import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { sendClientSms, phoneLast10 } from '../api/_lib/sms.js';
import handler from '../api/webhooks/twilio/sms.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();

// The text provider, mocked.
const sent = [];
let providerDown = false;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/api\.twilio\.com/.test(u)) {
    if (providerDown) return json({ message: 'Service unavailable', code: 20500 }, 503);
    sent.push(Object.fromEntries(new URLSearchParams(String(init.body || ''))));
    return json({ sid: `SM${sent.length}`, status: 'queued' }, 201);
  }
  return json({});
};

const URL_ = 'http://localhost:5173/api/webhooks/twilio/sms';
const sign = (params) => crypto.createHmac('sha1', process.env.IVY_TWILIO_AUTH_TOKEN)
  .update(Object.keys(params).sort().reduce((d, k) => d + k + (params[k] ?? ''), URL_)).digest('base64');
let sidN = 0;
async function reply(from, body) {
  const params = { From: from, To: '+15550000000', Body: body, MessageSid: `SMin_${S}_${++sidN}` };
  const res = { statusCode: 200, body: '', headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(s) { this.body = s || ''; return this; } };
  await handler({ method: 'POST', url: '/api/webhooks/twilio/sms', body: new URLSearchParams(params).toString(),
    headers: { 'x-twilio-signature': sign(params), host: 'localhost:5173', 'x-forwarded-proto': 'http' } }, res);
  return res;
}

const users = [];
async function mkBiz(label) {
  const uid = (await sql`INSERT INTO users (email, password_hash, terms_version, terms_accepted_at)
    VALUES (${`smsr-${label}-${S}@example.com`}, 'x', '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(uid);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name) VALUES (${uid}, ${label}) RETURNING id`).rows[0].id;
  return { uid, wid, label };
}
const mkClient = (biz, name, phone) => sql`INSERT INTO clients (workspace_id, name, phone, sms_consent_at, stage)
  VALUES (${biz.wid}, ${name}, ${phone}, NOW(), 'active') RETURNING id`.then((r) => r.rows[0].id);
// Messages a business has received by text from a given client.
const inbox = (biz, clientId) => sql`
  SELECT m.text FROM messages m JOIN message_threads t ON t.id = m.thread_id
   WHERE t.workspace_id = ${biz.wid} AND t.client_id = ${clientId} AND m.sender = 'client' AND m.meta->>'channel' = 'sms'
   ORDER BY m.created_at`.then((r) => r.rows.map((x) => x.text));
// A conversation of another kind (in-app), made to look newer or older.
async function inAppThread(biz, clientId, agoMinutes) {
  await sql.query(
    `INSERT INTO message_threads (workspace_id, client_id, last_message_at, last_message_preview)
     VALUES ($1, $2, NOW() - ($3 || ' minutes')::interval, 'in-app chat')
     ON CONFLICT (workspace_id, client_id) DO UPDATE SET last_message_at = EXCLUDED.last_message_at`, [biz.wid, clientId, String(agoMinutes)]);
}
const logRow = (biz, phone) => sql`SELECT last_sent_at FROM sms_outbound_log WHERE workspace_id = ${biz.wid} AND phone_last10 = ${phoneLast10(phone)}`.then((r) => r.rows[0] || null);
const text = (biz, phone, body) => sendClientSms({ phone, consentAt: new Date(), body, workspaceId: biz.wid });
const tick = () => new Promise((r) => setTimeout(r, 25));

async function run() {
  await ensureSchemaApplied();
  // A number unique to this run, so earlier runs cannot interfere.
  const n = String(S).slice(-7);
  const PHONE = `+1555${n}`;                                  // as the provider sends it
  const PHONE_PRETTY = `(555) ${n.slice(0, 3)}-${n.slice(3)}`; // as an owner typed it
  try {
    const salon = await mkBiz('Salon');
    const trainer = await mkBiz('Trainer');
    const salonClient = await mkClient(salon, 'Casey', PHONE_PRETTY);
    const trainerClient = await mkClient(trainer, 'Casey R', PHONE);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the reply goes to whoever texted last');
    // The trainer has the newest conversation, but it is an in-app chat.
    await inAppThread(salon, salonClient, 600);
    await inAppThread(trainer, trainerClient, 1);
    let r = await text(salon, PHONE_PRETTY, 'Reminder: your appointment is tomorrow at 10.');
    assert(r.ok === true && sent.at(-1)?.To === PHONE, 'the salon texts the client');
    assert(!!(await logRow(salon, PHONE)) && !(await logRow(trainer, PHONE)), 'and that is recorded for the salon only, under the number however it was typed');
    let res = await reply(PHONE, 'Running 10 minutes late, sorry!');
    assert(res.statusCode === 200, `the reply is accepted (${res.statusCode})`);
    assert((await inbox(salon, salonClient)).join('|') === 'Running 10 minutes late, sorry!', "it lands in the salon's inbox");
    assert((await inbox(trainer, trainerClient)).length === 0, "and not in the trainer's, who had the more recent conversation");
    const unread = (await sql`SELECT unread_biz FROM message_threads WHERE workspace_id = ${trainer.wid} AND client_id = ${trainerClient}`).rows[0].unread_biz;
    assert(Number(unread) === 0, 'the trainer sees no new message at all');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the other business texts later');
    await tick();
    r = await text(trainer, PHONE, 'Session moved to 6pm, ok?');
    assert(r.ok === true, 'the trainer texts the same person');
    res = await reply(PHONE, '6pm works');
    assert((await inbox(trainer, trainerClient)).join('|') === '6pm works', "the next reply lands in the trainer's inbox");
    assert((await inbox(salon, salonClient)).length === 1, "and the salon's inbox is unchanged");
    await tick();
    await text(salon, PHONE_PRETTY, 'See you tomorrow!');
    res = await reply(PHONE, 'See you');
    assert((await inbox(salon, salonClient)).length === 2 && (await inbox(trainer, trainerClient)).length === 1, 'and back to the salon once the salon texts again');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] only a text that went out counts');
    await tick();
    const before = (await logRow(trainer, PHONE)).last_sent_at.getTime();
    providerDown = true;
    r = await text(trainer, PHONE, 'This one fails');
    providerDown = false;
    assert(r.ok === false && (await logRow(trainer, PHONE)).last_sent_at.getTime() === before, 'a text the provider refused is not recorded');
    r = await sendClientSms({ phone: PHONE, consentAt: null, body: 'No consent', workspaceId: trainer.wid });
    assert(r.ok === false && (await logRow(trainer, PHONE)).last_sent_at.getTime() === before, 'nor is one blocked for lack of consent');
    res = await reply(PHONE, 'Still for the salon');
    assert((await inbox(salon, salonClient)).at(-1) === 'Still for the salon', 'so the reply still goes to the business that really texted last');
    assert((await sql`SELECT COUNT(*)::int AS n FROM sms_outbound_log WHERE phone_last10 = ${phoneLast10(PHONE)}`).rows[0].n === 2, 'one record per business and number, however many texts are sent');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] numbers with no recorded text');
    const n2 = String(S + 1).slice(-7);
    const OTHER = `+1556${n2}`;
    const c1 = await mkClient(salon, 'Robin', OTHER);
    const c2 = await mkClient(trainer, 'Robin', OTHER);
    await inAppThread(salon, c1, 5);
    await inAppThread(trainer, c2, 500);
    res = await reply(OTHER, 'Hello?');
    assert(res.statusCode === 200 && (await inbox(salon, c1)).length === 1 && (await inbox(trainer, c2)).length === 0, 'the reply is still delivered, by the old rule (the most recent conversation)');
    const SOLO = `+1557${n2}`;
    const solo = await mkClient(trainer, 'Jo', SOLO);
    res = await reply(SOLO, 'Only one business knows me');
    assert((await inbox(trainer, solo)).length === 1, 'a client of one business is delivered there, record or not');
    res = await reply(`+1558${n2}`, 'Who is this');
    assert(res.statusCode === 200, 'an unknown number is accepted and dropped, as before');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] STOP');
    res = await reply(PHONE, 'STOP');
    const stopped = (await sql`SELECT COUNT(*)::int AS n FROM clients WHERE id IN (${salonClient}, ${trainerClient}) AND sms_consent_at IS NULL AND sms_stopped_at IS NOT NULL`).rows[0].n;
    assert(res.statusCode === 200 && stopped === 2, 'still switches texts off at every business, not only the one that texted last');
    assert((await inbox(salon, salonClient)).every((t) => t !== 'STOP'), 'and is not shown as a message');
  } finally {
    for (const uid of users) await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
