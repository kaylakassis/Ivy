// Starting a new authenticator setup must never weaken the protection an
// account already has.
//
// POST /api/auth/totp/enroll used to overwrite the live secret and the
// backup codes and clear "enrolled" on the spot. Anyone holding a signed-in
// session (a stolen cookie) could switch 2-step off with one request, no
// password and no alert, then bind their own authenticator.
//
// Now: a new setup waits as "pending"; the live one is replaced only when a
// code from the new setup is accepted; and changing 2-step that is already
// on needs the password.
//
//   [1] app on: no password, wrong password
//   [2] app on: right password prepares a setup, sign-in is unchanged
//   [3] only a code from the new app switches over; the owner is emailed
//   [4] email codes on: adding an app needs the password, backup codes kept
//   [5] nothing on: setup works as before, abandoned setups do nothing
//   [6] a setup started before this change can still be finished
//   [7] turning 2-step off, or email codes on, drops an unconfirmed setup
//   [8] the screen asks for the password
//
// Run: node --import ./tests/bootstrap.mjs ./tests/totp-reenroll.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);

import { readFileSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import enrollHandler from '../api/auth/totp/enroll.js';
import verifyHandler from '../api/auth/totp/verify.js';
import disableHandler from '../api/auth/totp/disable.js';
import challengeHandler from '../api/auth/totp/challenge.js';
import mfaDisable from '../api/auth/mfa/disable.js';
import emailSetup from '../api/auth/mfa/email-setup.js';
import emailEnable from '../api/auth/mfa/email-enable.js';
import meHandler from '../api/auth/me.js';
import loginHandler from '../api/auth/login.js';
import { hashPassword, signSession, signMfaToken } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import { base32Decode, base32Encode, generateSecret, generateTotp, generateBackupCodes, hashBackupCode } from '../api/_lib/totp.js';
import { renderSecurityAlert } from '../api/_lib/securityNotify.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const PASSWORD = 'correct horse battery';

// Capture outbound mail.
const sent = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) sent.push(JSON.parse(init.body || '{}'));
  return { ok: true, status: 200, json: async () => ({ id: 'captured' }), text: async () => '{}' };
};
const mailTo = (email) => sent.filter((m) => (m.to || []).includes(email));
const settle = () => new Promise((r) => setTimeout(r, 400));

let ipC = 0;
function makeReq({ method = 'POST', body = {}, cookie } = {}) {
  ipC++;
  return {
    method, url: '/test', query: {}, body,
    headers: {
      'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-forwarded-for': `198.51.102.${10 + (ipC % 200)}`, 'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/130',
      ...(cookie ? { cookie } : {}),
    },
  };
}
function makeRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { const key = k.toLowerCase(); if (key === 'set-cookie') { (this.headers[key] ||= []).push(...[].concat(v)); } else this.headers[key] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s; return this; },
  };
}
const call = async (handler, opts) => { const res = makeRes(); await handler(makeReq(opts), res); return res; };
const hasCookie = (res, name) => (res.headers['set-cookie'] || []).some((c) => c.startsWith(name + '=') && !c.startsWith(name + '=;'));

const users = [];
// Each account gets its own rate-limit keys (they are keyed on the user).
async function mkUser(tag, { app = false, email = false } = {}) {
  const addr = `totp-re-${tag}-${S}@example.com`;
  const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${addr}, ${await hashPassword(PASSWORD)}, 'Owner Person', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(id);
  const u = { id, email: addr, cookie: `ivy_session=${signSession(id)}`, secret: null, backup: null };
  if (app || email) {
    u.backup = generateBackupCodes(10);
    const hashed = u.backup.map((c) => ({ hash: hashBackupCode(c), used_at: null }));
    await sql`UPDATE users SET totp_backup_codes_hashed = ${JSON.stringify(hashed)}::jsonb WHERE id = ${id}`;
  }
  if (app) {
    u.secret = generateSecret();
    await sql`UPDATE users SET totp_secret_encrypted = ${encrypt(base32Encode(u.secret))}, totp_enrolled_at = NOW() - INTERVAL '30 days' WHERE id = ${id}`;
  }
  if (email) await sql`UPDATE users SET mfa_email_enabled_at = NOW() - INTERVAL '30 days' WHERE id = ${id}`;
  return u;
}
const state = async (u) => (await sql`
  SELECT totp_secret_encrypted AS live, totp_backup_codes_hashed AS codes, totp_enrolled_at AS on_at,
         totp_pending_secret_encrypted AS pending, totp_pending_backup_codes_hashed AS pending_codes,
         mfa_email_enabled_at AS email_at
    FROM users WHERE id = ${u.id}`).rows[0];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The second step of sign-in, as the sign-in screen does it.
const challenge = (u, code) => call(challengeHandler, { body: { code, mfaToken: signMfaToken(u.id) } });
const signIn = (u) => call(loginHandler, { body: { email: u.email, password: PASSWORD } });
// The sign-in code step allows 5 tries a minute per account; this test
// makes more than that on purpose, so it starts each part with a clean count.
const fresh = (u) => sql`DELETE FROM rate_limits WHERE key LIKE ${'%' + u.id}`;

async function run() {
  await ensureSchemaApplied();
  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] authenticator app on: a signed-in session alone changes nothing');
    const A = await mkUser('a', { app: true });
    const before = await state(A);
    let r = await call(enrollHandler, { cookie: A.cookie });
    assert(r.statusCode === 400 && r.body?.code === 'password_required', `no password: refused (${r.statusCode})`);
    assert(!r.body?.secret && !r.body?.backupCodes, 'and no new secret or codes are handed out');
    let now = await state(A);
    assert(now.live === before.live && same(now.codes, before.codes) && !!now.on_at && now.pending == null, 'the secret, the backup codes and "on" are untouched');
    r = await signIn(A);
    assert(r.body?.mfaRequired === true && !hasCookie(r, 'ivy_session'), 'sign-in still stops for a code');
    r = await call(enrollHandler, { cookie: A.cookie, body: { password: 'not the password' } });
    assert(r.statusCode === 401, `wrong password: refused (${r.statusCode})`);
    now = await state(A);
    assert(now.live === before.live && same(now.codes, before.codes) && !!now.on_at && now.pending == null, 'still untouched');
    assert((await sql`SELECT 1 FROM audit_events WHERE target_user_id = ${A.id} AND action = 'totp.enroll.failed'`).rows.length === 1, 'the failed attempt is on the audit trail');
    await settle();
    assert(mailTo(A.email).length === 0, 'no email yet (nothing changed)');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] right password: a new setup is prepared, sign-in is unchanged');
    r = await call(enrollHandler, { cookie: A.cookie, body: { password: PASSWORD } });
    assert(r.statusCode === 200 && /^[A-Z2-7]+$/.test(r.body.secret) && r.body.backupCodes?.length === 10, `the new setup is returned (${r.statusCode})`);
    const newSecret = base32Decode(r.body.secret);
    const newBackup = r.body.backupCodes;
    now = await state(A);
    assert(now.live === before.live && same(now.codes, before.codes) && String(now.on_at) === String(before.on_at), 'what sign-in uses is exactly as it was');
    assert(!!now.pending && now.pending !== now.live && Array.isArray(now.pending_codes) && now.pending_codes.length === 10, 'the new setup waits as pending');
    r = await signIn(A);
    assert(r.body?.mfaRequired === true && !hasCookie(r, 'ivy_session'), 'sign-in still stops for a code');
    r = await challenge(A, generateTotp(newSecret));
    assert(r.statusCode === 401 && !hasCookie(r, 'ivy_session'), `a code from the unconfirmed new app does not sign in (${r.statusCode})`);
    r = await challenge(A, newBackup[0]);
    assert(r.statusCode === 401 && !hasCookie(r, 'ivy_session'), `nor does one of its backup codes (${r.statusCode})`);
    r = await challenge(A, generateTotp(A.secret));
    assert(r.statusCode === 200 && hasCookie(r, 'ivy_session'), 'the app already on the account still does');
    r = await call(meHandler, { method: 'GET', cookie: A.cookie });
    assert(!!r.body.user.totp_enrolled_at && !Object.keys(r.body.user).some((k) => /secret|backup|pending/.test(k)), '/auth/me: still on, and no secret of either setup leaves the server');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] only a code from the new app switches over');
    await fresh(A);
    r = await call(verifyHandler, { cookie: A.cookie, body: { code: '000000' } });
    assert(r.statusCode === 400, 'a wrong code is refused');
    r = await call(verifyHandler, { cookie: A.cookie, body: { code: generateTotp(A.secret) } });
    now = await state(A);
    assert(r.statusCode === 200 && now.live === before.live && !!now.pending, 'a code from the OLD app confirms that app and replaces nothing');
    await settle();
    assert(mailTo(A.email).length === 0, 'still no email');
    const pendingBefore = now.pending;
    r = await call(verifyHandler, { cookie: A.cookie, body: { code: generateTotp(newSecret) } });
    assert(r.statusCode === 200 && r.body.enrolled === true, `a code from the NEW app is accepted (${r.statusCode})`);
    now = await state(A);
    assert(now.live === pendingBefore && now.pending == null && now.pending_codes == null && !!now.on_at, 'the new setup is now the live one and nothing is left pending');
    assert(!same(now.codes, before.codes) && now.codes.length === 10 && now.codes.every((c) => c.used_at == null), 'with its own fresh backup codes');
    r = await challenge(A, generateTotp(newSecret));
    assert(r.statusCode === 200 && hasCookie(r, 'ivy_session'), 'sign-in takes the new app');
    // The old app is tested at a different time step so it cannot be a replay of anything above.
    r = await challenge(A, generateTotp(A.secret));
    assert(r.statusCode === 401 && !hasCookie(r, 'ivy_session'), `and no longer takes the old one (${r.statusCode})`);
    r = await challenge(A, A.backup[0]);
    assert(r.statusCode === 401, `the old backup codes stopped working (${r.statusCode})`);
    r = await challenge(A, newBackup[1]);
    assert(r.statusCode === 200 && hasCookie(r, 'ivy_session'), 'the new ones work');
    await settle();
    const alert = mailTo(A.email).find((m) => m.subject === 'Your authenticator app was replaced');
    assert(!!alert && mailTo(A.email).length === 1, `the owner is emailed that the app was replaced (${mailTo(A.email).map((m) => m.subject).join(' | ')})`);
    assert(/Codes from the app you used before no longer work/.test(alert?.html || '') && /didn&#39;t make this change|didn't make this change/.test(alert?.html || ''), 'and told what to do if it was not them');
    assert((await sql`SELECT 1 FROM audit_events WHERE target_user_id = ${A.id} AND action = 'totp.replaced'`).rows.length === 1, 'the replacement is on the audit trail');
    const rendered = renderSecurityAlert({ kind: 'two_factor', enabled: true, replaced: true, method: 'totp', firstName: 'Owner' });
    assert(!/[—–]/.test(rendered.subject + rendered.html.replace(/<style[\s\S]*?<\/style>/g, '')), 'no long dashes in the email');
    // A used setup cannot be confirmed twice.
    r = await call(verifyHandler, { cookie: A.cookie, body: { code: generateTotp(newSecret) } });
    assert(r.statusCode === 200 && (await state(A)).live === pendingBefore && mailTo(A.email).length === 1, 'confirming again changes nothing and sends nothing');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] email codes on: adding an app needs the password, and keeps the backup codes until it is confirmed');
    const E = await mkUser('e', { email: true });
    const eBefore = await state(E);
    r = await call(enrollHandler, { cookie: E.cookie });
    assert(r.statusCode === 400 && r.body?.code === 'password_required', 'no password: refused');
    assert(same((await state(E)).codes, eBefore.codes), 'the backup codes she saved are still good');
    r = await call(enrollHandler, { cookie: E.cookie, body: { password: PASSWORD } });
    assert(r.statusCode === 200, 'with the password the setup starts');
    const eSecret = base32Decode(r.body.secret);
    const eNewBackup = r.body.backupCodes;
    now = await state(E);
    assert(same(now.codes, eBefore.codes) && now.live == null && now.on_at == null && !!now.pending, 'backup codes unchanged while the setup is unconfirmed');
    r = await challenge(E, E.backup[0]);
    assert(r.statusCode === 200 && hasCookie(r, 'ivy_session'), 'and one of them still signs her in');
    r = await call(verifyHandler, { cookie: E.cookie, body: { code: generateTotp(eSecret) } });
    now = await state(E);
    assert(r.statusCode === 200 && !!now.on_at && !!now.live && now.pending == null && !!now.email_at, 'confirmed: the app is on alongside email codes');
    r = await challenge(E, eNewBackup[0]);
    assert(r.statusCode === 200, 'the backup codes shown with the app are the ones that work now');
    r = await challenge(E, E.backup[1]);
    assert(r.statusCode === 401, `as the screen says, they replace the earlier ones (${r.statusCode})`);
    await settle();
    assert(mailTo(E.email).some((m) => m.subject === 'Two-factor authentication is on'), 'she is emailed that the app was added');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] nothing on yet: setup works as before');
    const N = await mkUser('n');
    r = await call(enrollHandler, { cookie: N.cookie });
    assert(r.statusCode === 200 && !!r.body.secret, `first setup needs no password (${r.statusCode})`);
    const first = base32Decode(r.body.secret);
    r = await signIn(N);
    assert(hasCookie(r, 'ivy_session') && !r.body?.mfaRequired, 'password-only sign-in works mid-setup');
    r = await call(enrollHandler, { cookie: N.cookie });
    assert(r.statusCode === 200, 'starting again is allowed');
    const second = base32Decode(r.body.secret);
    const secondBackup = r.body.backupCodes;
    r = await call(verifyHandler, { cookie: N.cookie, body: { code: generateTotp(first) } });
    assert(r.statusCode === 400 && (await state(N)).on_at == null, 'the abandoned first setup can no longer be confirmed');
    r = await call(verifyHandler, { cookie: N.cookie, body: { code: generateTotp(second) } });
    now = await state(N);
    assert(r.statusCode === 200 && !!now.on_at && now.pending == null, 'the latest one can');
    r = await signIn(N);
    assert(r.body?.mfaRequired === true && !hasCookie(r, 'ivy_session'), 'sign-in now stops for a code');
    r = await challenge(N, secondBackup[0]);
    assert(r.statusCode === 200, 'and its backup codes work');
    const V = await mkUser('v');
    r = await call(verifyHandler, { cookie: V.cookie, body: { code: '123456' } });
    assert(r.statusCode === 400 && /Start enrollment first/.test(r.body?.error || ''), 'confirming with no setup started is refused');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[6] a setup started before this change can still be finished');
    const L = await mkUser('l');
    const legacy = generateSecret();
    await sql`UPDATE users SET totp_secret_encrypted = ${encrypt(base32Encode(legacy))} WHERE id = ${L.id}`;
    r = await signIn(L);
    assert(hasCookie(r, 'ivy_session'), 'it does not gate sign-in while unconfirmed');
    r = await call(verifyHandler, { cookie: L.cookie, body: { code: generateTotp(legacy) } });
    assert(r.statusCode === 200 && !!(await state(L)).on_at, 'its code turns it on');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[7] an unconfirmed setup does not outlive a change to 2-step');
    const D = await mkUser('d', { app: true });
    r = await call(enrollHandler, { cookie: D.cookie, body: { password: PASSWORD } });
    const dPending = base32Decode(r.body.secret);
    r = await call(disableHandler, { cookie: D.cookie, body: { password: PASSWORD } });
    now = await state(D);
    assert(r.statusCode === 200 && now.live == null && now.pending == null && now.pending_codes == null && now.on_at == null, 'turning the app off drops it');
    r = await call(verifyHandler, { cookie: D.cookie, body: { code: generateTotp(dPending) } });
    assert(r.statusCode === 400 && (await state(D)).on_at == null, 'so its code cannot switch 2-step back on');

    const D2 = await mkUser('d2', { app: true, email: true });
    await call(enrollHandler, { cookie: D2.cookie, body: { password: PASSWORD } });
    r = await call(mfaDisable, { cookie: D2.cookie, body: { password: PASSWORD, method: 'email' } });
    now = await state(D2);
    assert(r.statusCode === 200 && now.pending == null && !!now.on_at && !!now.live, 'turning email codes off drops it too, and leaves the app that is on');
    await call(enrollHandler, { cookie: D2.cookie, body: { password: PASSWORD } });
    r = await call(mfaDisable, { cookie: D2.cookie, body: { password: PASSWORD, method: 'all' } });
    now = await state(D2);
    assert(r.statusCode === 200 && now.pending == null && now.live == null && now.on_at == null, 'and so does turning everything off');

    // Started with no 2-step (no password needed), then email codes go on:
    // from here a change needs the password, so the earlier setup is dropped.
    const M = await mkUser('m');
    r = await call(enrollHandler, { cookie: M.cookie });
    const mPending = base32Decode(r.body.secret);
    r = await call(emailSetup, { cookie: M.cookie });
    const codeMail = mailTo(M.email).filter((m) => /code to turn on/.test(m.subject)).at(-1);
    r = await call(emailEnable, { cookie: M.cookie, body: { code: codeMail.subject.match(/^(\d{6})/)[1] } });
    now = await state(M);
    assert(r.statusCode === 200 && !!now.email_at && now.pending == null, 'turning email codes on drops a setup started without the password');
    const mCodes = now.codes;
    r = await call(verifyHandler, { cookie: M.cookie, body: { code: generateTotp(mPending) } });
    now = await state(M);
    assert(r.statusCode === 400 && now.on_at == null && same(now.codes, mCodes), 'its code is refused and her new backup codes are safe');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[8] the screen');
    const ui = readFileSync(new URL('../src/features/account/TwoFactor.jsx', import.meta.url), 'utf8');
    // The password is now asked for the first setup too, not only with 2-step on.
    assert(/if \(mode !== 'app-password'\) \{ open\('app-password'\); return; \}/.test(ui) && /api\.post\('\/auth\/totp\/enroll', \{ password \}\)/.test(ui), '"Set up" asks for the password and sends it, with 2-step on or off');
    const panel = ui.slice(ui.indexOf("mode === 'app-password' && ("), ui.indexOf("mode === 'app-setup' && setup && ("));
    assert(/Confirm your password to add an authenticator app\./.test(panel) && /label="Continue"/.test(panel) && !/[—–]/.test(panel), 'the prompt says why, in plain words');

    // ═══════════════════════════════════════════════════
    console.log('\n[9] the password prompt cannot be used to guess the password');
    const G = await mkUser('g', { app: true });
    const guesses = [];
    for (let i = 0; i < 5; i++) guesses.push((await call(enrollHandler, { cookie: G.cookie, body: { password: `guess ${i}` } })).statusCode);
    assert(guesses.every((c) => c === 401), `five wrong passwords are each turned down (${guesses.join(',')})`);
    r = await call(enrollHandler, { cookie: G.cookie, body: { password: PASSWORD } });
    assert(r.statusCode === 429 && /15 minutes/.test(r.body?.error || '') && !r.body?.secret, `the sixth try is refused for about 15 minutes, right password or not (${r.statusCode} "${r.body?.error}")`);
    await sql`UPDATE rate_limits SET attempted_at = attempted_at - INTERVAL '2 minutes' WHERE key = ${`totp:enroll:${G.id}`}`;
    r = await call(enrollHandler, { cookie: G.cookie, body: { password: 'another guess' } });
    assert(r.statusCode === 429, `two minutes later it is still refused (${r.statusCode})`);
    await sql`UPDATE rate_limits SET attempted_at = attempted_at - INTERVAL '14 minutes' WHERE key = ${`totp:enroll:${G.id}`}`;
    r = await call(enrollHandler, { cookie: G.cookie, body: { password: PASSWORD } });
    assert(r.statusCode === 200 && !!r.body?.secret, `after 15 minutes the right password works again (${r.statusCode})`);
    now = await state(G);
    assert(!!now.live && !!now.on_at && !!now.pending, 'and the app that is on stays on until the new one is confirmed');
  } finally {
    for (const id of users) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error('crashed:', e); process.exit(1); });
