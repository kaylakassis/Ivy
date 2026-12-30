// An account on an address you do not own (security list items 11 and 24).
//   [1] sign-up never signs in before the address is confirmed,
//       and never says whether the address has an account (11)
//   [2] iPhone apps from before this are no exception: they are told to check their email in
//       words they can show, and sign in once the link has been opened (11)
//   [3] "Keep my account" does not sign anyone in to an account whose address was never confirmed
//       (the older app's sign-up used to leave such accounts, signed in);
//       the address gets a link to choose a new password, which locks the stranger out (24)
//   [4] restoring a confirmed account still signs its owner in, and ends the sessions from before (24)
//   [5] the page
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-signup-restore.test.mjs
import { readFileSync } from 'node:fs';
process.env.APP_URL = 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../api/_lib/legal.js';
import { issueFormToken } from '../api/_lib/humanCheck.js';
import { signSession, hashPassword, OLDER_APP_CHECK_EMAIL_MESSAGE } from '../api/_lib/auth.js';
import { outbound } from './_lib/outbound.mjs';
import signupHandler from '../api/auth/signup.js';
import loginHandler from '../api/auth/login.js';
import meHandler from '../api/auth/me.js';
import deleteHandler from '../api/account/delete.js';
import restoreHandler from '../api/account/restore.js';
import resetHandler from '../api/auth/reset-password.js';
import { finishSignup } from './_lib/signup.mjs';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const HOST = 'www.joinivy.ai';
const PW = 'a-good-password-123';
const STRANGER_PW = 'the-strangers-password-9';
const APP = { 'x-client-platform': 'ios', origin: 'capacitor://localhost' };
const mkRes = () => ({ statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } });
let ipN = 1;
async function call(handler, { method = 'POST', token, bearer, body, headers = {} } = {}) {
  const req = { method, url: '/api/x', query: {}, headers: { host: HOST, origin: `https://${HOST}`, 'x-real-ip': `198.51.100.${(ipN++ % 250) + 1}`, 'content-type': 'application/json',
    ...(token ? { cookie: `ivy_session=${token}` } : {}), ...(bearer ? { authorization: `Bearer ${bearer}`, ...APP } : {}), ...headers } };
  if (body !== undefined) req.body = body;
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}
const form = (email, password, extra = {}) => ({
  email, password, name: 'Sam Signup', acceptedTermsVersion: CURRENT_TERMS_VERSION, acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
  acceptedAccountEmails: true, accountEmailsConsent: true, formToken: issueFormToken(Date.now() - 5000), ...extra,
});
const sessionOf = (res) => { const c = [].concat(res.headers['set-cookie'] || []).find((x) => /^ivy_session=[^;]+/.test(x) && !/Max-Age=0/.test(x)); return c ? c.split(';')[0].slice('ivy_session='.length) : null; };
const alive = async (opts) => (await call(meHandler, { method: 'GET', ...opts })).statusCode === 200;
const used = [];
const addr = (tag) => { const e = `sec-su-${tag}-${S}@example.com`; used.push(e); return e; };
const row = async (email) => (await sql`SELECT id, confirm_required, email_verified_at, deleted_at FROM users WHERE email = ${email}`).rows[0] || null;
const mailTo = (a, from = 0) => outbound.emails.slice(from).filter((m) => [].concat(m.to || []).includes(a));
const linkIn = (m, path) => decodeURIComponent((new RegExp(`${path}\\?token=([^"&\\s<]+)`).exec(m?.html || '') || [])[1] || '');
const waitFor = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 40)); } return null; };

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%' OR key LIKE 'login%' OR key LIKE 'restore:%' OR key LIKE 'reset:%' OR key LIKE 'account:delete:%'`;
  const taken = addr('taken');
  await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, signup_role) VALUES (${taken}, ${await hashPassword(PW)}, 'Tina Taken', NOW(), ${CURRENT_TERMS_VERSION}, 'owner')`;

  console.log('\n[1] sign-up from a script or a browser, without the newer flag');
  const victim = addr('victim');
  let r = await call(signupHandler, { body: form(victim, STRANGER_PW) });
  assert(r.statusCode === 202 && r.body?.checkEmail === true, `a new address is answered "check your email" (${r.statusCode})`);
  assert(!sessionOf(r) && !r.body?.token && !r.body?.user, 'with no session, no token and no account details');
  let u = await row(victim);
  assert(u && u.confirm_required === true && !u.email_verified_at, 'the account waits for the address to be confirmed');
  r = await call(loginHandler, { body: { email: victim, password: STRANGER_PW } });
  assert(r.statusCode === 401 && !sessionOf(r), `and cannot be signed in to until then (${r.statusCode})`);
  r = await call(signupHandler, { body: form(taken, STRANGER_PW) });
  assert(r.statusCode === 202 && r.body?.checkEmail === true && r.body?.code !== 'email_taken' && Object.keys(r.body).sort().join() === 'checkEmail,ticket',
    `an address that already has an account gets the very same answer (${r.statusCode} ${r.body?.code || ''})`);
  r = await call(signupHandler, { body: form(addr('copycat'), STRANGER_PW), headers: { 'x-client-platform': 'web' } });
  assert(r.statusCode === 202 && !sessionOf(r), 'saying "web" in the app header changes nothing');
  r = await call(signupHandler, { body: form(addr('web'), PW, { confirmFirst: true }) });
  assert(r.statusCode === 202 && typeof r.body?.ticket === 'string', 'the website (which sends the flag) is answered as before');

  console.log('\n[2] an iPhone app from before this');
  // Up to 1.0.7 the app sends no flag and expected the answer to sign it
  // in. It no longer does: the header that marks the app is one anyone can
  // send. The app shows the words of a refused request, so that is how it
  // is told to check its email.
  const appUser = addr('oldapp');
  r = await call(signupHandler, { body: form(appUser, PW), headers: APP });
  assert(r.statusCode === 409 && r.body?.code === 'confirm_email' && r.body?.error === OLDER_APP_CHECK_EMAIL_MESSAGE && !/[\u2013\u2014]/.test(r.body.error),
    `is told to check its email, in words it puts on the screen (${r.statusCode})`);
  assert(!r.body?.token && !r.body?.user && !sessionOf(r), 'and is not signed in by the answer: no token, no session, no account details');
  u = await row(appUser);
  assert(u && u.confirm_required === true && !u.email_verified_at, 'its account waits for the address to be confirmed, like any other');
  const appAnswer = JSON.stringify(r.body);
  r = await call(signupHandler, { body: form(taken, PW), headers: APP });
  assert(r.statusCode === 409 && JSON.stringify(r.body) === appAnswer && r.body?.code !== 'email_taken' && !/already exists/.test(r.body?.error || ''),
    `and gets the very same answer for an address that has an account (${r.statusCode})`);
  r = await call(loginHandler, { body: { email: appUser, password: PW }, headers: APP });
  assert(r.statusCode === 401 && !r.body?.token, `it cannot sign in before the link is opened (${r.statusCode})`);
  // The person opens the link on the phone and types the password they chose.
  const opened = await finishSignup({ email: appUser, password: PW, headers: { host: HOST } });
  r = await call(loginHandler, { body: { email: appUser, password: PW }, headers: APP });
  assert(opened.body?.confirmed === true && r.statusCode === 200 && typeof r.body?.token === 'string' && await alive({ bearer: r.body.token }),
    `once it is, the app signs in and its token works (${r.statusCode})`);
  r = await call(signupHandler, { body: form(addr('newapp'), PW, { confirmFirst: true }), headers: APP });
  assert(r.statusCode === 202 && !r.body?.token, 'the current app (which sends the flag) confirms first');

  console.log('\n[3] "Keep my account" on an address that was never confirmed');
  // A stranger has an account on someone else's address, then deletes it so
  // Ivy emails that person a "Keep my account" link. Sign-up no longer
  // hands out such an account, but the older app's sign-up did until now:
  // signed in at once, address never confirmed. This is one of those, with
  // the session it was given.
  const mark = addr('mark');
  const m = (await sql`INSERT INTO users (email, password_hash, name, terms_version, signup_role)
    VALUES (${mark}, ${await hashPassword(STRANGER_PW)}, 'Sam Signup', ${CURRENT_TERMS_VERSION}, 'owner') RETURNING id, confirm_required, email_verified_at`).rows[0];
  await sql`INSERT INTO workspaces (owner_id, subscription_status, trial_ends_at) VALUES (${m.id}, 'incomplete', NULL)`;
  const strangerToken = signSession(m.id);
  assert(m.confirm_required === false && !m.email_verified_at && await alive({ bearer: strangerToken }), 'the stranger has an account on the address, signed in, never confirmed (as the old app path left it)');
  const before = outbound.emails.length;
  r = await call(deleteHandler, { bearer: strangerToken, body: { confirmEmail: mark, password: STRANGER_PW } });
  assert(r.statusCode === 200 && r.body?.deleted === true, `and deletes it (${r.statusCode})`);
  const keep = await waitFor(() => mailTo(mark, before).find((m) => /account-recover\?token=/.test(m.html || '')));
  const recoverToken = linkIn(keep, 'account-recover');
  assert(!!recoverToken, 'the owner of the address is emailed a "Keep my account" link');
  const sentBefore = outbound.emails.length;
  r = await call(restoreHandler, { body: { token: recoverToken } });
  assert(r.statusCode === 200 && r.body?.restored === true, `opening it restores the account (${r.statusCode})`);
  assert(!sessionOf(r) && !r.body?.token && r.body?.signedIn !== true, 'but signs nobody in');
  assert(r.body?.passwordReset === true, 'and says a link to choose a new password is on its way');
  const choose = await waitFor(() => mailTo(mark, sentBefore).find((m) => /reset-password\?token=/.test(m.html || '')));
  const resetToken = linkIn(choose, 'reset-password');
  assert(!!resetToken && /Choose a new password/.test(choose?.html || '') && !/[\u2013\u2014]/.test(`${choose?.subject} ${choose?.html}`), 'that email arrives, in plain words');
  assert(await alive({ bearer: strangerToken }) === false, 'the stranger\'s session from before the deletion stays dead');
  r = await call(resetHandler, { body: { token: resetToken, password: 'only-the-owner-knows-77' } });
  const ownerSession = sessionOf(r);
  assert(r.statusCode === 200 && !!ownerSession && await alive({ token: ownerSession }), `choosing a password signs the owner in (${r.statusCode})`);
  r = await call(loginHandler, { body: { email: mark, password: STRANGER_PW } });
  assert(r.statusCode === 401 && !sessionOf(r), 'and the stranger\'s password no longer works');
  r = await call(restoreHandler, { body: { token: recoverToken } });
  assert(r.statusCode === 200 && r.body?.alreadyRestored === true && !sessionOf(r), 'opening the link a second time signs nobody in either');

  console.log('\n[4] restoring a confirmed account');
  const own = addr('owner');
  const o = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, signup_role) VALUES (${own}, ${await hashPassword(PW)}, 'Olive Owner', NOW(), ${CURRENT_TERMS_VERSION}, 'owner') RETURNING id`).rows[0];
  await sql`INSERT INTO workspaces (owner_id, name) VALUES (${o.id}, 'WS')`;
  const oldSession = signSession(o.id, { iat: Math.floor(Date.now() / 1000) - 3600 });
  const b4 = outbound.emails.length;
  r = await call(deleteHandler, { token: oldSession, body: { confirmEmail: own, password: PW } });
  const keep2 = await waitFor(() => mailTo(own, b4).find((m) => /account-recover\?token=/.test(m.html || '')));
  assert(r.statusCode === 200 && !!keep2, 'deleted, and the "Keep my account" email is sent');
  r = await call(restoreHandler, { body: { token: linkIn(keep2, 'account-recover') } });
  const back = sessionOf(r);
  assert(r.statusCode === 200 && r.body?.restored === true && !r.body?.passwordReset && !!back, 'the link restores the account and signs the owner in, as before');
  assert(back && await alive({ token: back }), 'that session works on the very next request');
  assert(await alive({ token: oldSession }) === false, 'a session from before the deletion does not come back with the account');
  r = await call(loginHandler, { body: { email: own, password: PW } });
  assert(r.statusCode === 200 && !!sessionOf(r), 'and the owner\'s password still works');
  const own2 = addr('owner-app');
  const o2 = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, signup_role) VALUES (${own2}, ${await hashPassword(PW)}, 'Otto Owner', NOW(), ${CURRENT_TERMS_VERSION}, 'owner') RETURNING id`).rows[0];
  const b5 = outbound.emails.length;
  await call(deleteHandler, { bearer: signSession(o2.id), body: { confirmEmail: own2 } });
  const keep3 = await waitFor(() => mailTo(own2, b5).find((m) => /account-recover\?token=/.test(m.html || '')));
  r = await call(restoreHandler, { body: { token: linkIn(keep3, 'account-recover') }, headers: APP });
  assert(r.statusCode === 200 && typeof r.body?.token === 'string' && await alive({ bearer: r.body.token }), 'in the iPhone app the restore hands back a token that works');

  console.log('\n[5] the page');
  const page = readFileSync(new URL('../src/features/auth/AccountRecoverPage.jsx', import.meta.url), 'utf8');
  assert(/r\.passwordReset \? 'choose-password' : 'done'/.test(page) && /state === 'choose-password'/.test(page), 'the restore page has a "choose a new password" step and does not claim to have signed anyone in');
  const step = page.slice(page.indexOf("state === 'choose-password'"), page.indexOf("state === 'already'"));
  assert(/a link to choose a new password/.test(step) && /Forgot password/.test(step) && !/[\u2013\u2014]/.test(step), 'in plain words, with a way to get another link');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const e of used) {
    const { rows } = await sql`SELECT id FROM users WHERE email = ${e} OR email LIKE ${e.replace('@', '+deleted-%@')}`.catch(() => ({ rows: [] }));
    for (const x of rows) { await sql`DELETE FROM workspaces WHERE owner_id = ${x.id}`.catch(() => {}); await sql`DELETE FROM users WHERE id = ${x.id}`.catch(() => {}); }
  }
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%' OR key LIKE 'login%' OR key LIKE 'restore:%' OR key LIKE 'reset:%' OR key LIKE 'account:delete:%'`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
