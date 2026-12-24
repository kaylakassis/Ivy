// Helper invitations have daily limits.
//
// An invite is an email from Ivy to whatever address the owner typed on a
// staff record. There was no limit on how many went out or to whom: the
// address can be changed and invited again, and "resend" could be pressed
// without end, so it was a way to send mail to people who never asked.
//
//   [1] one address: 5 invites a day, counted across every business
//   [2] a refused invite sends nothing and leaves the working link alone
//   [3] one business: 20 invites a day, whatever the addresses
//   [4] adding a helper with "invite" ticked follows the same limits
//   [5] an address that is not one address is refused
//
// Run: node --import ./tests/bootstrap.mjs ./tests/helper-invite-limits.test.mjs
process.env.APP_URL = 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { HELPER_INVITES_PER_ADDRESS_PER_DAY, HELPER_INVITES_PER_BUSINESS_PER_DAY } from '../api/_lib/helpers.js';
import staffIndex from '../api/staff/index.js';
import staffInvite from '../api/staff/[id]/invite.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const em = (k) => `hil-${S}-${k}@example.com`;

const sent = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const invitesTo = (a) => sent.filter((m) => (Array.isArray(m.to) ? m.to : [m.to]).map((x) => String(x).toLowerCase()).includes(a.toLowerCase()));

const mkRes = () => {
  const r = { statusCode: 200, body: null, headers: {} };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.getHeader = (k) => r.headers[k.toLowerCase()];
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.end = (b) => { if (b !== undefined) r.body = b; return r; };
  return r;
};
let ipN = 0;
const call = async (handler, { method = 'POST', body = {}, query = {}, cookie }) => {
  const res = mkRes();
  await handler({ method, url: '/test', query, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie, 'x-forwarded-for': `198.51.100.${(ipN++ % 200) + 20}` } }, res);
  return res;
};

async function mkOwner(name) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${em(`owner-${name}`)}, 'x', ${name}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0];
  const w = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.id}, ${`${name} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0];
  return { id: u.id, ws: w.id, cookie: `ivy_session=${signSession(u.id)}` };
}
const mkStaff = async (ws, name, email) => (await sql`INSERT INTO staff_members (workspace_id, name, email, active, owner_managed)
  VALUES (${ws}, ${name}, ${email}, TRUE, TRUE) RETURNING id`).rows[0].id;
const invite = (o, staffId) => call(staffInvite, { cookie: o.cookie, query: { id: staffId } });
const liveInvites = async (staffId) => (await sql`SELECT id FROM helper_invites WHERE staff_member_id = ${staffId} AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > NOW()`).rows;

async function run() {
  await ensureSchemaApplied();
  assert(HELPER_INVITES_PER_ADDRESS_PER_DAY === 5 && HELPER_INVITES_PER_BUSINESS_PER_DAY === 20, 'limits: 5 a day per address, 20 a day per business');
  const A = await mkOwner('A');
  const B = await mkOwner('B');

  console.log('\n[1] one address: 5 a day, across every business');
  const target = em('target');
  const sA = await mkStaff(A.ws, 'Tara Target', target);
  let r;
  for (let i = 1; i <= 5; i++) {
    // eslint-disable-next-line no-await-in-loop
    r = await invite(A, sA);
    assert(r.statusCode === 200 && r.body?.sent === true, `invite ${i} of 5 goes out (${r.statusCode})`);
  }
  assert(invitesTo(target).length === 5, 'five emails so far');
  const linkBefore = await liveInvites(sA);
  assert(linkBefore.length === 1, 'one working link (each resend replaces the last)');

  console.log('\n[2] a refused invite');
  r = await invite(A, sA);
  assert(r.statusCode === 429 && /several invites today/.test(r.body?.error || ''), `the 6th is refused (${r.statusCode} ${r.body?.error})`);
  assert(!/[—–]/.test(r.body?.error || ''), 'no em or en dash in the message');
  assert(invitesTo(target).length === 5, 'no email was sent');
  const linkAfter = await liveInvites(sA);
  assert(linkAfter.length === 1 && linkAfter[0].id === linkBefore[0].id, 'the link from the last invite still works');
  // Another business inviting the same person runs into the same limit.
  const sB = await mkStaff(B.ws, 'Tara At B', target.toUpperCase());
  r = await invite(B, sB);
  assert(r.statusCode === 429 && invitesTo(target).length === 5, 'a different business cannot send that address a 6th either');
  assert((await liveInvites(sB)).length === 0, 'and no link was made for it');
  const bCount = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`helper-invite:ws:${B.ws}`}`).rows[0].n;
  assert(bCount === 0, 'the refusal did not use up one of that business\'s own invites');
  // A different address at business B is fine.
  const sB2 = await mkStaff(B.ws, 'Someone Else', em('else'));
  r = await invite(B, sB2);
  assert(r.statusCode === 200 && invitesTo(em('else')).length === 1, 'business B can still invite someone else');

  console.log('\n[3] one business: 20 a day');
  const used = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`helper-invite:ws:${A.ws}`}`).rows[0].n;
  assert(used === 5, `business A has used 5 (${used})`);
  // The same staff record pointed at a new address each time: the way to
  // reach many inboxes with one seat.
  for (let i = 0; i < 2; i++) {
    // eslint-disable-next-line no-await-in-loop
    await sql`UPDATE staff_members SET email = ${em(`spray${i}`)} WHERE id = ${sA}`;
    // eslint-disable-next-line no-await-in-loop
    r = await invite(A, sA);
    assert(r.statusCode === 200 && invitesTo(em(`spray${i}`)).length === 1, `a new address on the same record is invited (${i + 1})`);
  }
  await sql.query(`INSERT INTO rate_limits (key, attempted_at) SELECT $1, NOW() - INTERVAL '3 hours' FROM generate_series(1, $2::int)`,
    [`helper-invite:ws:${A.ws}`, HELPER_INVITES_PER_BUSINESS_PER_DAY - 7 - 1]);
  await sql`UPDATE staff_members SET email = ${em('nineteen')} WHERE id = ${sA}`;
  r = await invite(A, sA);
  assert(r.statusCode === 200 && invitesTo(em('nineteen')).length === 1, 'the 20th today goes out');
  await sql`UPDATE staff_members SET email = ${em('twentyone')} WHERE id = ${sA}`;
  r = await invite(A, sA);
  assert(r.statusCode === 429 && /a lot of helper invites today/.test(r.body?.error || ''), `the 21st is refused, to an address never invited before (${r.statusCode} ${r.body?.error})`);
  assert(invitesTo(em('twentyone')).length === 0, 'nothing was sent');
  assert(!/[—–]/.test(r.body?.error || ''), 'no em or en dash in the message');

  console.log('\n[4] adding a helper with the invite ticked');
  const before = sent.length;
  r = await call(staffIndex, { cookie: A.cookie, body: { name: 'New Hire', email: em('newhire'), invite: true } });
  assert(r.statusCode === 429 && !!r.body?.staff?.id, `the record is saved and the answer says the invite did not go (${r.statusCode})`);
  assert(sent.length === before, 'no email');
  // The limit is a day long: yesterday's invites do not count.
  await sql`UPDATE rate_limits SET attempted_at = NOW() - INTERVAL '25 hours' WHERE key = ${`helper-invite:ws:${A.ws}`}`;
  await sql`DELETE FROM staff_members WHERE workspace_id = ${A.ws} AND id <> ${sA}`;
  await sql`UPDATE staff_members SET email = ${em('tomorrow')} WHERE id = ${sA}`;
  r = await invite(A, sA);
  assert(r.statusCode === 200 && invitesTo(em('tomorrow')).length === 1, 'a day later the business can invite again');

  console.log('\n[5] not one address');
  for (const bad of [`${em('x1')}, ${em('x2')}`, 'not-an-address', `Name <${em('x3')}>`]) {
    // eslint-disable-next-line no-await-in-loop
    await sql`UPDATE staff_members SET email = ${bad} WHERE id = ${sA}`;
    const n = sent.length;
    // eslint-disable-next-line no-await-in-loop
    r = await invite(A, sA);
    assert(r.statusCode === 400 && sent.length === n, `refused, nothing sent: ${bad.slice(0, 40)} (${r.statusCode})`);
  }

  await sql`DELETE FROM rate_limits WHERE key LIKE ${`helper-invite:%${S}%`} OR key IN (${`helper-invite:ws:${A.ws}`}, ${`helper-invite:ws:${B.ws}`})`;
  await sql`DELETE FROM workspaces WHERE id IN (${A.ws}, ${B.ws})`;
  await sql`DELETE FROM users WHERE id IN (${A.id}, ${B.id})`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
