// A ceiling on how fast one signed-in account can change things.
//
// About 350 signed-in endpoints that change something had no limit of
// their own. requireUser is the one gate they all pass, and it now counts
// every request that is not a read, per account (api/_lib/requestPace.js).
//
//   [1] under the lines nothing changes: saves go through, reads are never
//       counted, and one request is counted once however often the gate runs
//   [2] past the per-minute line the next change is refused with 429 and a
//       plain message, nothing is changed, reads still work, another
//       account is untouched, and a minute later it works again
//   [3] the per-hour line works the same way
//   [4] an operator, and an operator "viewing as" the account, are never
//       refused
//   [5] the refusal is written to the audit log once, not once per request
//   [6] the lines are settings, and "off" switches one off
//   [7] the shipped lines are the ones the comment in requestPace.js gives
//
// Run: node --import ./tests/bootstrap.mjs ./tests/write-pace.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession, requireUser } from '../api/_lib/auth.js';
import {
  paceWrites, PACE_CODE, PACE_AUDIT_ACTION, writesPerMinute, writesPerHour,
  DEFAULT_WRITES_PER_MINUTE, DEFAULT_WRITES_PER_HOUR,
} from '../api/_lib/requestPace.js';
import walkthrough from '../api/me/walkthrough.js';
import tutorials from '../api/me/tutorials.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
function mkReq({ method = 'POST', body = {}, token, url = '/api/me/walkthrough' }) {
  return { method, url, query: {}, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-forwarded-for': '203.0.113.77', cookie: `ivy_session=${token}` } };
}
const call = async (handler, opts) => { const r = mockRes(); await handler(mkReq(opts), r); return r; };

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const userIds = [];
async function mkUser(tag, { admin = false } = {}) {
  const r = await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type)
    VALUES (${`pace-${tag}-${S}@example.com`}, 'x', ${`Pace ${tag}`}, NOW(), ${admin ? 'super_admin' : 'regular'}) RETURNING id`;
  userIds.push(r.rows[0].id);
  return { id: r.rows[0].id, token: signSession(r.rows[0].id) };
}
const save = (u) => call(walkthrough, { token: u.token, body: { completed: true } });
const undo = (u) => call(walkthrough, { token: u.token, body: { reset: true } });
const read = (u) => call(tutorials, { method: 'GET', token: u.token, url: '/api/me/tutorials' });
const counted = async (u) => (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`writes:${u.id}`}`).rows[0].n;
const stamped = async (u) => !!(await sql`SELECT walkthrough_completed_at AS at FROM users WHERE id = ${u.id}`).rows[0].at;

async function run() {
  await ensureSchemaApplied();
  const env = { ...process.env };
  const setLines = (m, h) => { process.env.API_WRITES_PER_MINUTE = String(m); process.env.API_WRITES_PER_HOUR = String(h); };
  try {
    console.log('\n[1] under the lines nothing changes');
    setLines(5, 1000);
    const A = await mkUser('a');
    let r = await save(A);
    assert(r.statusCode === 200 && await stamped(A), `a save goes through (${r.statusCode})`);
    assert(await counted(A) === 1, 'and is counted once');
    for (let i = 0; i < 12; i++) r = await read(A);   // eslint-disable-line no-await-in-loop
    assert(r.statusCode === 200 && await counted(A) === 1, `twelve reads are not counted (${r.statusCode})`);
    // The gate asked twice for one request (a helper that checks again).
    const twice = mkReq({ token: A.token, body: {} });
    const g1 = await requireUser(twice, mockRes());
    const g2 = await requireUser(twice, mockRes());
    assert(g1?.id === A.id && g2?.id === A.id && await counted(A) === 2, 'one request is counted once however often the gate runs');

    console.log('\n[2] past the per-minute line');
    const B = await mkUser('b');
    const first = [];
    for (let i = 0; i < 5; i++) first.push((await save(B)).statusCode);   // eslint-disable-line no-await-in-loop
    assert(first.every((c) => c === 200), `the first five changes in a minute go through (${first.join(',')})`);
    r = await undo(B);
    assert(r.statusCode === 429 && r.body?.code === PACE_CODE, `the sixth is refused (${r.statusCode} ${r.body?.code})`);
    assert(typeof r.body?.error === 'string' && /wait/i.test(r.body.error) && !/[—–]/.test(r.body.error), `with a plain message ("${r.body?.error}")`);
    assert(Number(r.headers['retry-after']) === 60 && r.body?.retryAfterSeconds === 60, 'and says when to try again');
    assert(await stamped(B), 'nothing was changed by the refused request');
    assert(await counted(B) === 5, 'a refused request does not push the wait further out');
    r = await read(B);
    assert(r.statusCode === 200, `reading still works (${r.statusCode})`);
    const C = await mkUser('c');
    r = await save(C);
    assert(r.statusCode === 200, `another account is untouched (${r.statusCode})`);
    // Ten at once from an account with one left: no more than the line allows.
    const D = await mkUser('d');
    for (let i = 0; i < 4; i++) await save(D);   // eslint-disable-line no-await-in-loop
    const burst = await Promise.all(Array.from({ length: 10 }, () => save(D)));
    const through = burst.filter((x) => x.statusCode === 200).length;
    assert(through >= 1 && through <= 10 && burst.every((x) => [200, 429].includes(x.statusCode)), `a burst is answered with 200 or 429 only (${through} through)`);
    r = await save(D);
    assert(r.statusCode === 429, 'and after the burst the account is over the line');
    // A minute later.
    await sql`UPDATE rate_limits SET attempted_at = attempted_at - INTERVAL '61 seconds' WHERE key = ${`writes:${B.id}`}`;
    r = await undo(B);
    assert(r.statusCode === 200 && !(await stamped(B)), `a minute later the change goes through (${r.statusCode})`);

    console.log('\n[3] the per-hour line');
    setLines(1000, 8);
    const E = await mkUser('e');
    const hourly = [];
    for (let i = 0; i < 8; i++) hourly.push((await save(E)).statusCode);   // eslint-disable-line no-await-in-loop
    // Spread over the hour, so the minute line is not what stops it.
    await sql`UPDATE rate_limits SET attempted_at = attempted_at - INTERVAL '20 minutes' WHERE key = ${`writes:${E.id}`}`;
    r = await save(E);
    assert(hourly.every((c) => c === 200) && r.statusCode === 429 && r.body?.code === PACE_CODE, `the ninth change in an hour is refused (${r.statusCode})`);
    assert(/hour/i.test(r.body?.error || '') && Number(r.headers['retry-after']) === 600 && !/[—–]/.test(r.body?.error || ''), `and the message says so ("${r.body?.error}")`);
    await sql`UPDATE rate_limits SET attempted_at = attempted_at - INTERVAL '45 minutes' WHERE key = ${`writes:${E.id}`}`;
    r = await save(E);
    assert(r.statusCode === 200, `once the hour has passed it works again (${r.statusCode})`);

    console.log('\n[4] operators are never refused');
    setLines(3, 1000);
    const O = await mkUser('op', { admin: true });
    const ops = [];
    for (let i = 0; i < 8; i++) ops.push((await save(O)).statusCode);   // eslint-disable-line no-await-in-loop
    assert(ops.every((c) => c === 200), `an operator's own changes all go through (${ops.join(',')})`);
    const F = await mkUser('f');
    const viewAs = { id: F.id, token: signSession(F.id, { imp: O.id }, { expiresIn: 3600 }) };
    const viewed = [];
    for (let i = 0; i < 8; i++) viewed.push((await save(viewAs)).statusCode);   // eslint-disable-line no-await-in-loop
    assert(viewed.every((c) => c === 200) && await counted(F) === 0, `an operator viewing as the account is not counted or refused (${viewed.join(',')})`);

    console.log('\n[5] the refusal is written down once');
    const G = await mkUser('g');
    for (let i = 0; i < 3; i++) await save(G);   // eslint-disable-line no-await-in-loop
    const refused = [];
    for (let i = 0; i < 6; i++) refused.push((await save(G)).statusCode);   // eslint-disable-line no-await-in-loop
    await sleep(400);
    const notes = (await sql`SELECT meta FROM audit_events WHERE actor_user_id = ${G.id} AND action = ${PACE_AUDIT_ACTION}`).rows;
    assert(refused.every((c) => c === 429) && notes.length === 1, `six refused requests leave one line in the audit log (${notes.length})`);
    assert(notes[0]?.meta?.over === 'minute' && notes[0]?.meta?.path === '/api/me/walkthrough', 'saying which line and which address');

    console.log('\n[6] the lines are settings');
    setLines('off', 'off');
    const H = await mkUser('h');
    const free = [];
    for (let i = 0; i < 12; i++) free.push((await save(H)).statusCode);   // eslint-disable-line no-await-in-loop
    assert(free.every((c) => c === 200) && await counted(H) === 0, 'with both lines off nothing is counted or refused');
    setLines('off', 4);
    const I = await mkUser('i');
    const some = [];
    for (let i = 0; i < 5; i++) some.push((await save(I)).statusCode);   // eslint-disable-line no-await-in-loop
    assert(some.slice(0, 4).every((c) => c === 200) && some[4] === 429, `with only the hour line on, it is the one that stops a burst (${some.join(',')})`);
    process.env.API_WRITES_PER_MINUTE = 'banana'; process.env.API_WRITES_PER_HOUR = '-3';
    assert(writesPerMinute() === DEFAULT_WRITES_PER_MINUTE && writesPerHour() === DEFAULT_WRITES_PER_HOUR, 'a setting that is not a number falls back to the shipped line');
    const noUser = mockRes();
    assert(await paceWrites(mkReq({ token: 'x' }), noUser, null) === false && noUser.statusCode === 200, 'with nobody signed in there is nothing to count');

    console.log('\n[7] the shipped lines');
    delete process.env.API_WRITES_PER_MINUTE; delete process.env.API_WRITES_PER_HOUR;
    assert(writesPerMinute() === 240 && writesPerHour() === 3000, `240 a minute and 3,000 an hour (${writesPerMinute()}, ${writesPerHour()})`);
    const J = await mkUser('j');
    const normal = [];
    for (let i = 0; i < 40; i++) normal.push((await save(J)).statusCode);   // eslint-disable-line no-await-in-loop
    assert(normal.every((c) => c === 200), 'forty saves in a few seconds, more than any screen sends, all go through');
  } finally {
    for (const k of ['API_WRITES_PER_MINUTE', 'API_WRITES_PER_HOUR']) { if (k in env) process.env[k] = env[k]; else delete process.env[k]; }
    for (const id of userIds) {
      await sql`DELETE FROM rate_limits WHERE key = ${`writes:${id}`}`.catch(() => {});   // eslint-disable-line no-await-in-loop
      await sql`DELETE FROM audit_events WHERE actor_user_id = ${id}`.catch(() => {});   // eslint-disable-line no-await-in-loop
      await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});   // eslint-disable-line no-await-in-loop
    }
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
