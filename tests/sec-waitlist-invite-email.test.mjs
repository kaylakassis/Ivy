// A personal waitlist invite opens sign-up for the address it was sent to
// and no other. It used to let its holder create any number of accounts on
// any addresses for 30 days. The invited person can still retry after a
// failed first attempt, and the shared beta password is unchanged.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-waitlist-invite-email.test.mjs
import bcrypt from 'bcryptjs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { setLaunchMode, makeInviteToken, attemptBypass } from '../api/_lib/earlyAccess.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../api/_lib/legal.js';
import redeemHandler from '../api/early-access/invite.js';
import signupHandler from '../api/auth/signup.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
// A browser sign-up is answered 202 (confirm the address first); the
// phone app's own sign-up is answered 200 or 201. All three made the account.
const signedUp = (r) => [200, 201, 202].includes(r.statusCode);
function makeRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { const key = k.toLowerCase(); if (key === 'set-cookie') { (this.headers[key] ||= []).push(v); } else { this.headers[key] = v; } },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; }, write() {} };
}
let ipN = 0;
function req({ body = {}, headers = {} } = {}) {
  ipN++;
  return { method: 'POST', url: '/test', query: {}, body, headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', 'x-forwarded-for': `203.0.113.${ipN % 250}`, ...headers } };
}
const cookieOf = (res, name) => { const c = (res.headers['set-cookie'] || []).find((x) => x.startsWith(name + '=')); return c ? decodeURIComponent(c.split(';')[0].slice(name.length + 1)) : null; };

const S = Date.now();
const invited = `wli-${S}@example.com`;
const emails = [invited, `wli-other-${S}@example.com`, `wli-third-${S}@example.com`, `wli-beta-${S}@example.com`];
let savedHash;

async function signup(email, cookie, extra = {}) {
  const r = makeRes();
  await signupHandler(req({ body: { email, password: 'a-sufficiently-long-password', name: 'Wl Person',
    acceptedTermsVersion: CURRENT_TERMS_VERSION, acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION, ...extra },
  headers: cookie ? { cookie } : {} }), r);
  return r;
}
const accounts = async (email) => (await sql`SELECT COUNT(*)::int AS n FROM users WHERE LOWER(email) = ${email.toLowerCase()}`).rows[0].n;

async function run() {
  await ensureSchemaApplied();
  savedHash = (await sql`SELECT early_access_password_hash FROM app_settings WHERE id = 1`).rows[0]?.early_access_password_hash ?? null;
  const row = (await sql`INSERT INTO waitlist_signups (email, name, status) VALUES (${invited}, 'Wl Person', 'invited') RETURNING id`).rows[0];
  await setLaunchMode('waitlist');

  let r = makeRes();
  await redeemHandler(req({ body: { token: makeInviteToken(row.id, invited) } }), r);
  const inviteCookie = `ea_invite=${encodeURIComponent(cookieOf(r, 'ea_invite') || '')}`;
  assert(r.statusCode === 200 && inviteCookie.length > 20, 'the invite link is redeemed');

  console.log('\n[1] the invite does not open sign-up for other addresses');
  r = await signup(emails[1], inviteCookie);
  assert(r.statusCode === 403 && r.body?.code === 'invite_other_email', `another address is refused (${r.statusCode} ${r.body?.code})`);
  assert(await accounts(emails[1]) === 0, 'and no account is made for it');
  assert((r.body?.error || '').includes(invited) && !/[\u2013\u2014]/.test(r.body?.error || ''), 'the reason names the invited address in plain words');
  r = await signup(emails[2], inviteCookie);
  assert(r.statusCode === 403 && await accounts(emails[2]) === 0, `nor a second one (${r.statusCode})`);
  r = await signup(emails[1], inviteCookie, { mode: 'client' });
  assert(r.statusCode === 403 && await accounts(emails[1]) === 0, `nor a client account on another address (${r.statusCode})`);

  console.log('\n[2] the invited person gets in, and can retry');
  r = await signup(invited, inviteCookie, { password: 'short' });
  assert(r.statusCode === 400 && await accounts(invited) === 0, `a first attempt that fails (bad password) makes nothing (${r.statusCode})`);
  r = await signup(invited.toUpperCase(), inviteCookie);
  assert(signedUp(r) && await accounts(invited) === 1, `the retry succeeds, capitals or not (${r.statusCode})`);
  r = await signup(invited, inviteCookie);
  assert(r.body?.code !== 'waitlist_only' && r.body?.code !== 'invite_other_email' && await accounts(invited) === 1, `trying again is not turned away by the waitlist, and makes no second account (${r.statusCode})`);

  console.log('\n[3] no invite, and the shared beta password');
  r = await signup(emails[3]);
  assert(r.statusCode === 403 && r.body?.code === 'waitlist_only', `no invite: still the waitlist (${r.statusCode})`);
  await sql`UPDATE app_settings SET early_access_password_hash = ${await bcrypt.hash('beta-pass-for-test', 4)} WHERE id = 1`;
  const beta = await attemptBypass('beta-pass-for-test');
  r = await signup(emails[3], `ea_pass=${beta.cookieValue}`);
  assert(signedUp(r) && await accounts(emails[3]) === 1, `the beta password still lets any address in (${r.statusCode})`);
  r = await signup(emails[2], `ea_pass=${beta.cookieValue}; ${inviteCookie}`);
  assert(signedUp(r), `also when the same browser holds an invite (${r.statusCode})`);
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { await setLaunchMode('open'); } catch { /* best-effort cleanup */ }
    try { await sql`UPDATE app_settings SET early_access_password_hash = ${savedHash ?? null} WHERE id = 1`; } catch { /* best-effort cleanup */ }
    try { await sql.query('DELETE FROM users WHERE LOWER(email) = ANY($1::text[])', [emails]); } catch { /* best-effort cleanup */ }
    try { await sql`DELETE FROM waitlist_signups WHERE LOWER(email) = ${invited}`; } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
