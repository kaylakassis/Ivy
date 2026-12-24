// The sign-in lock cannot be turned on someone else, or outrun.
//
//   [1] Locking somebody else out. The counter for "this email from this
//       IP" was named login:fail:<email>:<ip>, and the counter for "this
//       email from anywhere" login:fail:<email>. An email may contain ":",
//       so signing in five times as "owner@x.com:203.0.113.7" wrote the
//       very key that locks owner@x.com at 203.0.113.7. A stranger who
//       knows an owner's address and IP could lock her out for an hour,
//       again and again.
//   [2] Outrunning the lock. The count was read before the password was
//       checked and the failure recorded after. A burst of parallel
//       guesses all read the count first, so all of them were tried:
//       far more than five guesses at one account, and far more than
//       twenty from one machine across accounts.
//   [3] Everything the lock already did still works.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/login-lock-race.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import * as rl from '../api/_lib/rate-limit.js';
import loginHandler from '../api/auth/login.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PW = 'Correct-horse-battery-9!';
const ipIn = (net) => `198.18.${net}.${Math.floor(Math.random() * 200) + 10}`;
function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; }, writeHead(c) { this.statusCode = c; return this; } };
}
async function signIn(ip, email, password) {
  const r = mockRes();
  await loginHandler({ method: 'POST', url: '/api/auth/login', query: {}, body: { email, password },
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', 'x-real-ip': ip, 'user-agent': 'test' } }, r);
  return r;
}
const emails = [];
async function mkUser(tag) {
  const email = `lockrace-${tag}-${S}@example.com`;
  emails.push(email);
  await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${email}, ${await hashPassword(PW)}, 'Lock Race', NOW())`;
  return email;
}
const tally = (rs) => rs.reduce((m, r) => { m[r.statusCode] = (m[r.statusCode] || 0) + 1; return m; }, {});

async function run() {
  await ensureSchemaApplied();
  const origErr = console.error; console.error = () => {};

  console.log('\n[1] nobody can lock someone else out');
  const owner = await mkUser('owner');
  const ownerIp = ipIn(81);
  const strangerIp = ipIn(82);
  const forged = `${owner}:${ownerIp}`;
  const misses = [];
  for (let i = 0; i < 6; i++) misses.push(await signIn(strangerIp, forged, `guess-${i}`));
  assert(misses.every((r) => r.statusCode === 401 || r.statusCode === 429), `a stranger signs in six times as "<owner's email>:<owner's IP>" and is refused (${JSON.stringify(tally(misses))})`);
  let r = await signIn(ownerIp, owner, PW);
  assert(r.statusCode === 200, `the owner, at that IP, with the right password, still gets in (${r.statusCode}${r.body?.error ? ': ' + r.body.error : ''})`);
  // The other shapes of the same trick.
  for (const typed of [`${owner}|${ownerIp}`, `${ownerIp}|${owner}`, `pair:${ownerIp}:${owner}`, `${ownerIp}:${owner}`]) {
    for (let i = 0; i < 6; i++) await signIn(strangerIp, typed, 'x');   // eslint-disable-line no-await-in-loop
    await sql`DELETE FROM rate_limits WHERE key = ${`login:ipfail:${strangerIp}`}`;   // eslint-disable-line no-await-in-loop
  }
  r = await signIn(ownerIp, owner, PW);
  assert(r.statusCode === 200, `nor with the address and email joined any other way (${r.statusCode})`);
  const keys = typeof rl.loginFailKeys === 'function' ? rl.loginFailKeys('a@b.co', '1.2.3.4') : null;
  assert(!!keys && new Set([keys.pairKey.split(':')[1], keys.emailKey.split(':')[1], keys.ipKey.split(':')[1]]).size === 3, 'the three counters live under three different prefixes');

  console.log('\n[2] a burst of parallel guesses');
  const victim = await mkUser('victim');
  const attackIp = ipIn(83);
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => signIn(attackIp, victim, `wrong-${i}`)));
  let t = tally(burst);
  assert((t[401] || 0) <= 5 && (t[401] || 0) + (t[429] || 0) === 30, `30 wrong passwords at once for one account: at most 5 are tried, the rest are locked out (${JSON.stringify(t)})`);
  let kept = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key LIKE ${`login:%${attackIp}%`} AND key LIKE ${`%${victim}%`}`).rows[0].n;
  assert(kept <= 5 && kept >= (t[401] || 0), `only the passwords that were tried are counted; refused attempts leave nothing behind (${kept} kept)`);
  // Burst after burst, then one at a time: five wrong passwords in all, ever.
  const more = [...await Promise.all(Array.from({ length: 30 }, (_, i) => signIn(attackIp, victim, `again-${i}`)))];
  for (let i = 0; i < 8; i++) more.push(await signIn(attackIp, victim, `slow-${i}`));
  // (The fifth wrong password is itself answered "locked", so count the
  // record of what was tried rather than the 401s.)
  const tried = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key LIKE ${`login:pairfail:${attackIp}%`}`).rows[0].n;
  const answered401 = (t[401] || 0) + (tally(more)[401] || 0);
  assert(tried === 5 && answered401 <= 4 && more.slice(-3).every((x) => x.statusCode === 429 && x.body?.locked === true), `however the guesses arrive, five are tried in the hour and then the account is locked there (${tried} tried)`);
  r = await signIn(attackIp, victim, PW);
  assert(r.statusCode === 429 && r.body?.locked === true, 'even the right password is refused from that address while it is locked');
  r = await signIn(ipIn(84), victim, PW);
  assert(r.statusCode === 200, 'the real owner of that account, elsewhere, signs in normally');
  // One machine, many accounts at once.
  const sprayIp = ipIn(85);
  const targets = [];
  for (let i = 0; i < 40; i++) targets.push(await mkUser(`spray${i}`));   // eslint-disable-line no-await-in-loop
  const spray = await Promise.all(targets.map((e) => signIn(sprayIp, e, 'Password123!')));
  t = tally(spray);
  assert((t[401] || 0) <= 20 && (t[401] || 0) + (t[429] || 0) === 40, `one machine trying a common password on 40 accounts at once: at most 20 are tried (${JSON.stringify(t)})`);
  const sprayMore = [];
  for (let i = 0; i < 40; i++) sprayMore.push(await signIn(sprayIp, targets[i], 'Winter2026!'));
  const sprayTried = (t[401] || 0) + (tally(sprayMore)[401] || 0);
  assert(sprayTried === 20 && sprayMore.slice(-5).every((x) => x.statusCode === 429), `and however they arrive, twenty in the hour, then that machine is locked (${sprayTried} tried)`);
  r = await signIn(sprayIp, targets[39], PW);
  assert(r.statusCode === 429, 'for every account, the right password included');
  // A burst that contains the right password among wrong ones: the right
  // one may only win if it is among the five that are tried.
  const mixed = await mkUser('mixed');
  const mixIp = ipIn(86);
  const mix = await Promise.all(Array.from({ length: 30 }, (_, i) => signIn(mixIp, mixed, i === 29 ? PW : `nope-${i}`)));
  t = tally(mix);
  assert((t[401] || 0) + (t[200] || 0) <= 5, `in a burst of 30, never more than five passwords are looked at (${JSON.stringify(t)})`);

  console.log('\n[3] the lock still works the way it did');
  const u = await mkUser('plain');
  const ip = ipIn(87);
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await signIn(ip, u, PW)).statusCode);
  assert(codes.every((c) => c === 200), `six correct sign-ins in a row all succeed (${codes.join(',')})`);
  const left = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key LIKE ${`login:%${ip}%`}`).rows[0].n;
  assert(left === 0, `and leave no marks against the account or the address (${left})`);
  const seq = [];
  for (let i = 0; i < 5; i++) seq.push(await signIn(ip, u, `nope-${i}`));
  assert(seq.slice(0, 4).map((x) => x.body?.attemptsLeft).join(',') === '4,3,2,1' && seq[4].statusCode === 429 && seq[4].body?.locked === true,
    `wrong passwords count down 4,3,2,1 and the fifth locks (${seq.map((x) => x.statusCode).join(',')})`);
  r = await signIn(ip, u, PW);
  assert(r.statusCode === 429 && Number(r.headers['retry-after']) > 3500, 'the right password is refused while locked, with about an hour to wait');
  for (let i = 0; i < 3; i++) await signIn(ip, u, PW);
  const stay = (await sql`SELECT COUNT(*)::int AS n, MIN(attempted_at) AS oldest FROM rate_limits WHERE key LIKE ${`login:pairfail:${ip}%`}`).rows[0];
  assert(stay.n === 5, `trying again while locked does not add to the count (${stay.n})`);
  r = await signIn(ipIn(88), u, PW);
  assert(r.statusCode === 200, 'the lock is for that address only: the owner on another device gets in');
  // Four misses, then the right password: in, and the slate is clean.
  const u2 = await mkUser('four');
  const ip2 = ipIn(89);
  for (let i = 0; i < 4; i++) await signIn(ip2, u2, 'nope');
  r = await signIn(ip2, u2, PW);
  const after = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key LIKE ${`login:pairfail:${ip2}%`} OR key = ${`login:emailfail:${u2}`}`).rows[0].n;
  assert(r.statusCode === 200 && after === 0, `four misses then the right password: signed in, earlier misses forgiven (${r.statusCode}, ${after} left)`);
  r = await signIn(ip2, `nobody-${S}@example.com`, 'x');
  assert(r.statusCode === 401 && r.body?.attemptsLeft === 4, 'an address with no account answers exactly like a wrong password');

  console.error = origErr;
  await sql`DELETE FROM rate_limits WHERE key LIKE 'login:%198.18.8%'`;
  await sql.query('DELETE FROM users WHERE email = ANY($1::text[])', [emails]);
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
