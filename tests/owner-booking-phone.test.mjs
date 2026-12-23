// A booking the owner adds by hand finds the client by phone however the
// number is typed, and stores it the standard way.
//
// Every other path keeps a phone number as "+15551234567". This one kept
// whatever was typed and matched it letter for letter, so "(555) 123-4567"
// and "555.123.4567" were two different clients, neither of them the
// "+15551234567" the same person left when booking online. One client
// became several records, each with part of their history.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/owner-booking-phone.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import handler from '../api/calendar/bookings.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
let wid, cookie, slot = 0;
const day = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10);
async function book(clientName, clientPhone, extra = {}) {
  slot += 1;
  const res = mockRes();
  await handler({ method: 'POST', url: '/api/calendar/bookings', query: {},
    body: { date: day, startMin: 300 + slot * 20, endMin: 315 + slot * 20, clientName, clientPhone, skipConflictCheck: true, ...extra },
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie } }, res);
  const clientId = res.body?.booking?.clientId || res.body?.booking?.client_id
    || (await sql`SELECT client_id FROM bookings WHERE workspace_id = ${wid} ORDER BY created_at DESC LIMIT 1`).rows[0]?.client_id;
  return { res, clientId };
}
const clients = async () => (await sql`SELECT id, name, phone FROM clients WHERE workspace_id = ${wid} ORDER BY created_at`).rows;
const phoneOf = async (id) => (await sql`SELECT phone FROM clients WHERE id = ${id}`).rows[0]?.phone;
const mkClient = async (name, phone) => (await sql`INSERT INTO clients (workspace_id, name, phone, stage, created_at) VALUES (${wid}, ${name}, ${phone}, 'active', NOW() - INTERVAL '1 day') RETURNING id`).rows[0].id;

async function run() {
  await ensureSchemaApplied();
  const origErr = console.error; console.error = () => {};
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`ownphone-${S}@example.com`}, 'x', 'Own Phone', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  wid = (await sql`INSERT INTO workspaces (owner_id, name) VALUES (${uid}, 'Phone Studio') RETURNING id`).rows[0].id;
  cookie = `ivy_session=${signSession(uid)}`;

  console.log('\n[1] the same person, typed different ways, is one client');
  let a = await book('Maya Ortiz', '(555) 201-4477');
  assert(a.res.statusCode < 300 && !!a.clientId, `the booking is made (${a.res.statusCode}${a.res.body?.error ? ': ' + a.res.body.error : ''})`);
  assert((await phoneOf(a.clientId)) === '+15552014477', `the number is stored the standard way (${await phoneOf(a.clientId)})`);
  const ways = ['555.201.4477', '555-201-4477', '5552014477', '+1 555 201 4477', '1 (555) 201-4477', ' +15552014477 ', '555 201 4477'];
  const ids = new Set([a.clientId]);
  for (const w of ways) { const b = await book('Maya O.', w); ids.add(b.clientId); }   // eslint-disable-line no-await-in-loop
  assert(ids.size === 1, `seven more bookings with the number typed seven other ways all go to that client (${ids.size} client${ids.size === 1 ? '' : 's'})`);
  assert((await clients()).length === 1, `and there is one client record, not ${(await clients()).length}`);
  const n = (await sql`SELECT COUNT(*)::int AS n FROM bookings WHERE workspace_id = ${wid} AND client_id = ${a.clientId}`).rows[0].n;
  assert(n === 8, `with all eight bookings on it (${n})`);

  console.log('\n[2] records made before this fix are found too');
  const legacy = await mkClient('Old Format', '(555) 303-9000');
  let b = await book('Old Format', '555-303-9000');
  assert(b.clientId === legacy, 'a client saved as "(555) 303-9000" is found when the owner types "555-303-9000"');
  b = await book('Old Format', '+15553039000');
  assert(b.clientId === legacy, 'and when it is typed in the international form');
  const online = await mkClient('Booked Online', '+15554048000');
  b = await book('Booked Online', '(555) 404-8000');
  assert(b.clientId === online, 'a client who booked online ("+15554048000") is found when the owner types "(555) 404-8000"');
  const dotted = await mkClient('Dotted', '1.555.505.1000');
  b = await book('Dotted', '5555051000');
  assert(b.clientId === dotted, 'a client saved with the country code and dots is found from the bare ten digits');
  const uk = await mkClient('London Client', '+44 20 7946 0958');
  b = await book('London Client', '+442079460958');
  assert(b.clientId === uk && (await phoneOf(uk)) === '+44 20 7946 0958', 'a number from another country matches, and the saved record is left as it was');

  console.log('\n[3] different people stay different people');
  const before = (await clients()).length;
  b = await book('Someone Else', '(555) 201-4478');
  assert(b.clientId !== a.clientId && (await clients()).length === before + 1, 'a number one digit off is a new client');
  b = await book('Other Country', '+445552014477');
  assert(b.clientId !== a.clientId, 'the same digits under another country code are a different number');
  const short = await book('Local Only', '201-4477');
  assert(short.res.statusCode < 300 && short.clientId !== a.clientId && (await phoneOf(short.clientId)) === '201-4477',
    'a short local number is not confused with a full one, and is kept as typed (nothing the owner types is refused)');
  const again = await book('Local Only', '201 4477');
  assert(again.clientId === short.clientId, 'and typed again with a space it is the same client');
  const noDigits = await mkClient('No Number', 'n/a');
  b = await book('Walk In', 'ask');
  assert(b.res.statusCode < 300 && b.clientId !== noDigits, 'words in the phone box never match another client whose phone box holds words');
  // Another business's client with the same number is never matched.
  const uid2 = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`ownphone2-${S}@example.com`}, 'x', 'Other', NOW()) RETURNING id`).rows[0].id;
  const wid2 = (await sql`INSERT INTO workspaces (owner_id, name) VALUES (${uid2}, 'Other Studio') RETURNING id`).rows[0].id;
  const theirs = (await sql`INSERT INTO clients (workspace_id, name, phone, stage, created_at) VALUES (${wid2}, 'Theirs', '+15556067000', 'active', NOW() - INTERVAL '5 days') RETURNING id`).rows[0].id;
  b = await book('Mine', '555-606-7000');
  const owner = (await sql`SELECT workspace_id FROM clients WHERE id = ${b.clientId}`).rows[0]?.workspace_id;
  assert(b.clientId !== theirs && owner === wid, 'another business\'s client with the same number is never used');

  console.log('\n[4] the rest of the form behaves as before');
  const withEmail = await mkClient('Has Email', '+15557071000');
  await sql`UPDATE clients SET email = ${`hasemail-${S}@example.com`} WHERE id = ${withEmail}`;
  b = await book('Has Email', '555-999-0000', { clientEmail: `hasemail-${S}@example.com` });
  assert(b.clientId === withEmail, 'email is still tried first');
  b = await book('Picked', '555-000-1111', { clientId: a.clientId });
  assert(b.clientId === a.clientId, 'a client picked from the list is used as is');
  const r = await book('Nobody', '');
  assert(r.res.statusCode === 400 && /email or phone/i.test(r.res.body?.error || ''), 'no email and no phone is still refused');

  console.error = origErr;
  await sql`DELETE FROM workspaces WHERE id IN (${wid}, ${wid2})`;
  await sql`DELETE FROM users WHERE id IN (${uid}, ${uid2})`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
