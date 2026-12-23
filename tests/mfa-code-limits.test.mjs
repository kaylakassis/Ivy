// 2-step codes: each works once, and wrong ones have a daily limit.
//
// For someone who already has the password, the second step was the only
// thing in the way, and it gave:
//   - five tries a minute with no daily ceiling: 7,200 guesses a day at a
//     six-digit code with three valid values at any moment, about a 1 in
//     50 chance per day
//   - a code that could be used again for as long as it stayed valid
//     (about a minute and a half), so a code seen being typed, or relayed
//     through a fake sign-in page, signed a second person in
//
//   [1] an authenticator code signs in once; the same code again is
//       refused, also when both arrive together
//   [2] twenty wrong six-digit codes in 24 hours, then codes are paused;
//       a backup code still works; right codes do not use up the allowance
//   [3] a burst of parallel guesses cannot get past the daily limit
//   Also in [1]: after moving to a new authenticator, its first code works
//   (the stored step belongs to the old one)
//
// Run: node --import ./tests/bootstrap.mjs ./tests/mfa-code-limits.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import * as challengeMod from '../api/auth/totp/challenge.js';
import { hashPassword, signMfaToken } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import { generateSecret, base32Encode, generateTotp, hashBackupCode } from '../api/_lib/totp.js';

const challengeHandler = challengeMod.default;
const DAILY = challengeMod.MFA_WRONG_CODES_PER_DAY || 20;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
let ipC = 0;
function makeRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { const key = k.toLowerCase(); if (key === 'set-cookie') (this.headers[key] ||= []).push(...(Array.isArray(v) ? v : [v])); else this.headers[key] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s; return this; } };
}
async function challenge(uid, code) {
  ipC += 1;
  const res = makeRes();
  await challengeHandler({ method: 'POST', url: '/test', query: {}, body: { code },
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-real-ip': `198.51.${100 + (ipC % 100)}.${10 + (ipC % 200)}`, cookie: `ivy_mfa=${signMfaToken(uid)}` } }, res);
  return res;
}
const signedIn = (r) => r.statusCode === 200 && !!r.body?.user && (r.headers['set-cookie'] || []).some((c) => /^ivy_session=.+/.test(c) && !/^ivy_session=;/.test(c));
const created = [];
async function mkUser(tag, backups = ['ABCD-EFGH']) {
  const uid = (await sql`INSERT INTO users (email, password_hash, terms_version, terms_accepted_at)
    VALUES (${`mfalim-${tag}-${S}@example.com`}, ${await hashPassword('CorrectHorse9')}, '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  created.push(uid);
  const secret = generateSecret();
  await sql`UPDATE users SET totp_secret_encrypted = ${encrypt(base32Encode(secret))}, totp_enrolled_at = NOW(),
      totp_backup_codes_hashed = ${JSON.stringify(backups.map((b) => ({ hash: hashBackupCode(b), used_at: null })))}::jsonb WHERE id = ${uid}`;
  return { uid, secret };
}
// The per-minute limit is not what this test is about.
const clearMinute = (uid) => sql`DELETE FROM rate_limits WHERE key = ${`totp:challenge:${uid}`} OR key LIKE 'mfa:challenge:ip:198.51.%'`;
const wrongFor = (secret, i) => { let c = String(100000 + i * 7919).slice(0, 6); if (c === generateTotp(secret)) c = '999999'; return c; };
// Not within three seconds of a code changing, so "the current code" stays the current code.
const settle = async () => { const into = (Date.now() / 1000) % 30; if (into > 26) await new Promise((r) => setTimeout(r, (31 - into) * 1000)); };

async function run() {
  await ensureSchemaApplied();
  const origErr = console.error; console.error = () => {};

  console.log('\n[1] an authenticator code works once');
  const A = await mkUser('once');
  await settle();
  const code = generateTotp(A.secret);
  let r = await challenge(A.uid, code);
  assert(signedIn(r), `the code signs in (${r.statusCode})`);
  r = await challenge(A.uid, code);
  assert(r.statusCode === 401 && !signedIn(r), `the same code again is refused (${r.statusCode})`);
  assert(/already been used/i.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `and says why ("${r.body?.error}")`);
  const B = await mkUser('pair');
  await settle();
  const both = await Promise.all([challenge(B.uid, generateTotp(B.secret)), challenge(B.uid, generateTotp(B.secret))]);
  assert(both.filter(signedIn).length === 1, `the same code sent twice at once signs in once (${both.map((x) => x.statusCode).join(',')})`);
  const stored = (await sql`SELECT totp_last_step FROM users WHERE id = ${A.uid}`).rows[0]?.totp_last_step;
  assert(Math.abs(Number(stored) - Math.floor(Date.now() / 30000)) <= 1, 'the step of the last code used is kept on the account');
  // The next code, when it comes, works: simulate by moving the stored step back.
  await sql`UPDATE users SET totp_last_step = totp_last_step - 5 WHERE id = ${A.uid}`;
  await settle();
  r = await challenge(A.uid, generateTotp(A.secret));
  assert(signedIn(r), 'a later code signs in as usual');
  // Moving to a new authenticator: the step kept on the account belongs to
  // the old one, so the new app's first code works even when the old app's
  // code for this same half minute (or a later one) was already used.
  const fresh = generateSecret();
  await sql`UPDATE users SET totp_secret_encrypted = ${encrypt(base32Encode(fresh))}, totp_enrolled_at = NOW() WHERE id = ${A.uid}`;
  await settle();
  await sql`UPDATE users SET totp_last_step = ${Math.floor(Date.now() / 30000) + 1} WHERE id = ${A.uid}`;
  await clearMinute(A.uid);
  const firstNew = generateTotp(fresh);
  r = await challenge(A.uid, firstNew);
  assert(signedIn(r), `after moving to a new authenticator, its first code signs in (${r.statusCode})`);
  r = await challenge(A.uid, firstNew);
  assert(r.statusCode === 401 && /already been used/i.test(r.body?.error || ''), `and that code still works only once (${r.statusCode})`);
  await clearMinute(A.uid);
  r = await challenge(A.uid, generateTotp(A.secret));
  assert(r.statusCode === 401 && !signedIn(r), 'a code from the old authenticator no longer signs in');
  await clearMinute(A.uid);
  r = await challenge(A.uid, 'ABCD-EFGH');
  assert(signedIn(r), 'a backup code is not affected');

  console.log('\n[2] a daily limit on wrong codes');
  const C = await mkUser('day', ['WXYZ-2345', 'QRST-6789']);
  const outcomes = [];
  for (let i = 0; i < DAILY; i++) {
    await clearMinute(C.uid);   // eslint-disable-line no-await-in-loop
    outcomes.push((await challenge(C.uid, wrongFor(C.secret, i))).statusCode);   // eslint-disable-line no-await-in-loop
  }
  assert(outcomes.every((c) => c === 401), `${DAILY} wrong codes are each answered "that code didn't match" (${[...new Set(outcomes)].join(',')})`);
  await clearMinute(C.uid);
  r = await challenge(C.uid, wrongFor(C.secret, 99));
  assert(r.statusCode === 429 && r.body?.locked === true, `the next one is refused outright (${r.statusCode})`);
  assert(/backup code/i.test(r.body?.error || '') && /24 hours/.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `with a message that says what to do ("${r.body?.error}")`);
  await clearMinute(C.uid);
  await settle();
  r = await challenge(C.uid, generateTotp(C.secret));
  assert(r.statusCode === 429 && !signedIn(r), 'while paused, even the right six-digit code is refused (it could be the lucky guess)');
  const counted = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`mfa:wrong:day:${C.uid}`}`).rows[0].n;
  assert(counted === DAILY, `refused attempts do not add to the count, so the pause is not stretched (${counted})`);
  await clearMinute(C.uid);
  r = await challenge(C.uid, 'WXYZ-2345');
  assert(signedIn(r), `the owner can still sign in with a backup code (${r.statusCode})`);
  await clearMinute(C.uid);
  r = await challenge(C.uid, 'NOPE-NOPE');
  assert(r.statusCode === 401, 'a wrong backup code is just wrong (not counted as a six-digit guess)');
  // After the 24 hours the codes work again.
  await sql`UPDATE rate_limits SET attempted_at = NOW() - INTERVAL '25 hours' WHERE key = ${`mfa:wrong:day:${C.uid}`}`;
  await clearMinute(C.uid);
  await settle();
  r = await challenge(C.uid, generateTotp(C.secret));
  assert(signedIn(r), 'a day later the codes work again');
  // Right codes never use up the allowance.
  const D = await mkUser('good');
  for (let i = 0; i < 4; i++) {
    await clearMinute(D.uid);   // eslint-disable-line no-await-in-loop
    await sql`UPDATE users SET totp_last_step = NULL WHERE id = ${D.uid}`;   // eslint-disable-line no-await-in-loop
    await settle();   // eslint-disable-line no-await-in-loop
    r = await challenge(D.uid, generateTotp(D.secret));   // eslint-disable-line no-await-in-loop
  }
  const used = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`mfa:wrong:day:${D.uid}`}`).rows[0].n;
  assert(signedIn(r) && used === 0, `signing in with the right code leaves the allowance untouched (${used} counted)`);
  await clearMinute(D.uid);
  await challenge(D.uid, wrongFor(D.secret, 1));
  const used1 = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`mfa:wrong:day:${D.uid}`}`).rows[0].n;
  assert(used1 === 1, 'one wrong code counts as one');

  console.log('\n[3] a burst of parallel guesses');
  const E = await mkUser('burst');
  let judgedWrong = 0;
  for (let round = 0; round < 4; round++) {
    await clearMinute(E.uid);   // eslint-disable-line no-await-in-loop
    // The per-minute limit is lifted for the test; this is what the daily one does alone.
    const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => challenge(E.uid, wrongFor(E.secret, round * 40 + i))));   // eslint-disable-line no-await-in-loop
    judgedWrong += burst.filter((x) => x.statusCode === 401).length;
  }
  for (let i = 0; i < 30; i++) {
    await clearMinute(E.uid);   // eslint-disable-line no-await-in-loop
    if ((await challenge(E.uid, wrongFor(E.secret, 500 + i))).statusCode === 401) judgedWrong += 1;   // eslint-disable-line no-await-in-loop
  }
  assert(judgedWrong === DAILY, `190 wrong codes, in bursts and one by one: ${DAILY} are looked at, the rest refused (${judgedWrong})`);

  console.error = origErr;
  for (const id of created) {
    await sql`DELETE FROM rate_limits WHERE key LIKE ${'%' + id + '%'}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
