// One account per email address, whatever the capitals or stray spaces.
//
// users.email was UNIQUE but case-sensitive, so "Irene@x.com" and
// "irene@x.com" could be two accounts, and signup / login / password reset
// each lowercased (or not) on their own. Now every path normalises with
// normalizeAccountEmail (trim + lowercase), lookups are LOWER(email), and a
// unique index on LOWER(email) backs it up. Two signups racing for the same
// address give exactly one account, never a 500.
//
// Sign-up answers "check your email" whatever was typed (it never says an
// address is taken, and never signs anyone in), so "refused" here means: no
// second account, and the first one keeps its own password. The account is
// finished from the emailed link (finishSignup).
//
// Run: node --import ./tests/bootstrap.mjs ./tests/account-email-unique.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../api/_lib/legal.js';
import { normalizeAccountEmail, isUniqueViolation, OLDER_APP_CHECK_EMAIL_MESSAGE } from '../api/_lib/auth.js';
import signupHandler from '../api/auth/signup.js';
import loginHandler from '../api/auth/login.js';
import forgotHandler from '../api/auth/forgot-password.js';
import { KIND_RESET } from '../api/_lib/tokens.js';
import { finishSignup } from './_lib/signup.mjs';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// Global outbound mute: welcome / verification / reset emails.
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 'x' }), text: async () => '{}' });

const TAG = `emailuniq${Date.now()}${Math.floor(Math.random() * 1e4)}`;
let ipCounter = 0;
const nextIp = () => `203.0.113.${10 + (++ipCounter % 200)}`;

function makeRes() {
  return {
    statusCode: 200, headers: {}, body: null,
    setHeader(k, v) {
      const key = k.toLowerCase();
      if (key === 'set-cookie') { (this.headers[key] ||= []).push(v); } else this.headers[key] = v;
    },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s; return this; },
  };
}
const HOST = 'localhost:3000';
function makeReq(body, headers = {}) {
  return {
    method: 'POST', url: '/test', query: {}, body,
    headers: {
      'content-type': 'application/json',
      origin: `http://${HOST}`, host: HOST,
      'x-forwarded-for': nextIp(), ...headers,
    },
  };
}
const PASSWORD = 'sufficiently-long-pass-123';
// What a second sign-up for a taken address types as its password. It must
// never become the account's password.
const OTHER_PASSWORD = 'someone-elses-pass-456';
// The website's sign-up form (confirmFirst): the answer is 202 "check your
// email" with a ticket, whatever was typed (api/auth/signup.js).
const signupBody = (email, name = 'Irene Test', password = PASSWORD) => ({
  email, name, password,
  acceptedTermsVersion: CURRENT_TERMS_VERSION,
  acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
  confirmFirst: true,
});
// What an iPhone app up to 1.0.7 sends: its platform header and no
// confirmFirst. It is told the same thing in the words of a refused request.
const OLDER_APP = { 'x-client-platform': 'ios' };
const olderAppBody = (email, name, password) => { const b = signupBody(email, name, password); delete b.confirmFirst; return b; };
const call = async (handler, body, headers) => { const r = makeRes(); await handler(makeReq(body, headers), r); return r; };
const hasSession = (r) => [].concat(r.headers['set-cookie'] || []).some((c) => /^ivy_session=[^;]+/.test(c) && !/Max-Age=0/.test(c));
const checkEmailAnswer = (r) => r.statusCode === 202 && r.body?.checkEmail === true && typeof r.body?.ticket === 'string' && !hasSession(r);
const accountsFor = async (email) =>
  (await sql`SELECT id, email, password_hash FROM users WHERE LOWER(email) = ${email.toLowerCase()}`).rows;

async function cleanup() {
  const { rows } = await sql.query(`SELECT id FROM users WHERE LOWER(email) LIKE $1`, [`%${TAG}%`]);
  for (const r of rows) {
    await sql`DELETE FROM workspaces WHERE owner_id = ${r.id}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${r.id}`.catch(() => {});
  }
  await sql.query(`DELETE FROM rate_limits WHERE key LIKE $1`, [`%${TAG}%`]).catch(() => {});
}

async function run() {
  try {
    await ensureSchemaApplied();
    await cleanup();

    console.log('\n[0] normalisation helper');
    assert(normalizeAccountEmail('  Irene@Example.COM ') === 'irene@example.com', 'trim + lowercase');
    assert(normalizeAccountEmail(null) === '' && normalizeAccountEmail(42) === '', 'non-strings become empty');
    assert(normalizeAccountEmail('i.r.e.n.e+work@gmail.com') === 'i.r.e.n.e+work@gmail.com', 'Gmail dots and +aliases are kept (distinct addresses)');
    assert(normalizeAccountEmail('a'.repeat(400) + '@x.com').length === 254, 'capped at 254 characters');

    console.log('\n[1] signup stores the normalised address');
    const mixed = `  Irene.${TAG}@Example.COM `;
    const canonical = `irene.${TAG}@example.com`;
    let r = await call(signupHandler, signupBody(mixed));
    assert(checkEmailAnswer(r), `mixed-case signup with spaces accepted: "check your email", nobody signed in (got ${r.statusCode} ${JSON.stringify(r.body?.error || '')})`);
    let rows = await accountsFor(canonical);
    assert(rows.length === 1 && rows[0].email === canonical, `stored as "${rows[0]?.email}"`);
    // Opening the emailed link finishes the account, whatever capitals were typed.
    let done = await finishSignup({ email: mixed.trim(), ticket: r.body?.ticket, headers: { host: HOST } });
    assert(done.statusCode === 200 && done.body?.signedIn === true && done.body?.user?.email === canonical, `the link finishes it under the normalised address (got ${done.statusCode})`);
    const firstHash = (await accountsFor(canonical))[0]?.password_hash;

    console.log('\n[2] case-variant signups make no second account');
    for (const variant of [canonical, canonical.toUpperCase(), ` Irene.${TAG}@example.com`]) {
      r = await call(signupHandler, signupBody(variant, 'Irene Again', OTHER_PASSWORD));
      assert(checkEmailAnswer(r) && !/already|exists/i.test(JSON.stringify(r.body)),
        `"${variant.trim().slice(0, 40)}…" gets the same "check your email" answer as a new address (got ${r.statusCode})`);
      rows = await accountsFor(canonical);
      assert(rows.length === 1 && rows[0].id === done.userId && rows[0].password_hash === firstHash,
        'and the account that was there is the only one, with its own password');
    }
    // The older iPhone app is told the same thing its own way, taken or not.
    r = await call(signupHandler, olderAppBody(canonical.toUpperCase(), 'Irene Again', OTHER_PASSWORD), OLDER_APP);
    assert(r.statusCode === 409 && r.body?.error === OLDER_APP_CHECK_EMAIL_MESSAGE && r.body?.code === 'confirm_email' && !hasSession(r),
      `an older app trying a variant is told to check its email, never "already exists" (got ${r.statusCode})`);
    assert(r.body?.code !== 'email_taken' && r.body?.details?.code !== 'email_taken', 'no "email_taken" answer any more');
    rows = await accountsFor(canonical);
    assert(rows.length === 1 && rows[0].password_hash === firstHash, 'still exactly one account');

    console.log('\n[3] the database refuses a case variant on its own');
    const idx = await sql`SELECT 1 FROM pg_indexes WHERE tablename = 'users' AND indexname = 'uq_users_email_lower'`;
    assert(idx.rows.length === 1, 'unique index on LOWER(email) exists');
    let dbErr = null;
    try {
      await sql`INSERT INTO users (email, password_hash, name) VALUES (${canonical.toUpperCase()}, 'x', 'Raw')`;
    } catch (e) { dbErr = e; }
    assert(dbErr && isUniqueViolation(dbErr), `raw INSERT of the upper-case variant fails with a unique violation (${dbErr?.code})`);

    console.log('\n[4] parallel signups for one new address: one account, no 500');
    const racer = `Race.${TAG}@Example.com`;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      call(signupHandler, signupBody(i % 2 ? racer.toLowerCase() : racer, `Racer ${i}`))));
    const codes = results.map((x) => x.statusCode);
    assert(codes.every((c) => c === 202), `all six are answered 202 (${codes.join(',')})`);
    assert(results.every((x) => checkEmailAnswer(x)), 'winner and losers get the same "check your email" answer, so none can tell which it was');
    assert(!codes.some((c) => c >= 500), 'no 500s');
    const raceRows = await accountsFor(racer);
    assert(raceRows.length === 1, 'one user row');
    const ws = await sql`SELECT COUNT(*)::int AS n FROM workspaces WHERE owner_id = ${raceRows[0]?.id}`;
    assert(ws.rows[0].n === 1, 'and one business');
    // Exactly one of the six tickets is the account's own: only it signs in from the link.
    let signedIn = 0;
    for (const x of results) {
      const fin = await finishSignup({ email: racer, ticket: x.body?.ticket, headers: { host: HOST } });
      if (fin.body?.signedIn === true && fin.cookie) signedIn++;
    }
    assert(signedIn === 1, `exactly one of the six can finish the account from the link (${signedIn})`);
    assert((await accountsFor(racer)).length === 1, 'still one user row once it is finished');

    console.log('\n[5] sign-in works with any capitals or spaces');
    for (const typed of [canonical, canonical.toUpperCase(), `  Irene.${TAG}@EXAMPLE.com  `]) {
      r = await call(loginHandler, { email: typed, password: PASSWORD });
      assert(r.statusCode === 200 && r.body?.user?.email === canonical, `login as "${typed.trim().slice(0, 30)}…" → 200 (got ${r.statusCode} ${r.body?.error || ''})`);
    }
    r = await call(loginHandler, { email: canonical.toUpperCase(), password: 'wrong-password-123' });
    assert(r.statusCode === 401, 'wrong password still refused');
    r = await call(loginHandler, { email: canonical, password: OTHER_PASSWORD });
    assert(r.statusCode === 401, 'and so is the password a later sign-up for the same address typed');

    console.log('\n[6] a legacy mixed-case row is still found (login + reset)');
    // Simulate a row stored before normalisation (the migration lowercases
    // these; one that could not be lowercased stays as it was).
    const legacyCanonical = `legacy.${TAG}@example.com`;
    r = await call(signupHandler, signupBody(legacyCanonical, 'Legacy Owner'));
    done = await finishSignup({ email: legacyCanonical, ticket: r.body?.ticket, headers: { host: HOST } });
    const legacyId = done.body?.user?.id;
    assert(!!legacyId && done.body?.signedIn === true, 'legacy account created and finished');
    await sql`UPDATE users SET email = ${`Legacy.${TAG}@Example.com`} WHERE id = ${legacyId}`;
    r = await call(loginHandler, { email: legacyCanonical, password: PASSWORD });
    assert(r.statusCode === 200 && r.body?.user?.id === legacyId, `lowercase login finds the mixed-case row (got ${r.statusCode})`);
    r = await call(signupHandler, signupBody(legacyCanonical, 'Legacy Twin', OTHER_PASSWORD));
    const legacyRows = await accountsFor(legacyCanonical);
    assert(checkEmailAnswer(r) && legacyRows.length === 1 && legacyRows[0].id === legacyId && legacyRows[0].email === `Legacy.${TAG}@Example.com`,
      `signup cannot create a lowercase twin of it (got ${r.statusCode}, ${legacyRows.length} row(s))`);
    const before = await sql`SELECT COUNT(*)::int AS n FROM auth_tokens WHERE user_id = ${legacyId} AND kind = ${KIND_RESET}`;
    r = await call(forgotHandler, { email: `  LEGACY.${TAG}@EXAMPLE.COM ` });
    const after = await sql`SELECT COUNT(*)::int AS n FROM auth_tokens WHERE user_id = ${legacyId} AND kind = ${KIND_RESET}`;
    assert(r.statusCode === 200 && after.rows[0].n === before.rows[0].n + 1, 'password reset with different capitals issues a reset link');
  } catch (err) {
    console.error('Fatal:', err.message, err.stack);
    fail++;
  } finally {
    await cleanup().catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run();
