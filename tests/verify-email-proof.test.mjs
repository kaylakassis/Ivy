// The "confirm your email" link only confirms an account for someone who
// shows they made it.
//
// Opening the link proves the inbox. It does not prove who chose the
// password: anyone can sign up with someone else's address. If the real
// owner of the address (or a mail scanner that opens links) then opened
// the genuine email, the account was confirmed with the stranger's
// password still working, and the client portal attached every client
// record with that email to the stranger's account.
//
//   [1] a stranger signs up with someone's address; she opens the email
//   [2] she takes the account for herself with "reset your password"
//   [3] the same for an account an older app made, signed in before
//       confirming (sign-up no longer does that; such accounts exist)
//   [4] what counts as showing you made the account
//   [5] the password step is paced, and gives nothing away
//   [6] an address that is already confirmed has nothing to prove
//   [7] the page
//
// Run: node --import ./tests/bootstrap.mjs ./tests/verify-email-proof.test.mjs
import { readFileSync } from 'node:fs';
process.env.APP_URL = 'https://www.joinivy.ai';
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_proof';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../api/_lib/legal.js';
import { issueFormToken } from '../api/_lib/humanCheck.js';
import { createToken, KIND_RESET, KIND_VERIFY } from '../api/_lib/tokens.js';
import { signSession, invalidateUserCache } from '../api/_lib/auth.js';
import { myClientIds } from '../api/_lib/clientPortal.js';
import signupHandler from '../api/auth/signup.js';
import loginHandler from '../api/auth/login.js';
import verifyHandler from '../api/auth/verify-email.js';
import statusHandler from '../api/auth/signup-status.js';
import resetHandler from '../api/auth/reset-password.js';
import meHandler from '../api/auth/me.js';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const HOST = 'www.joinivy.ai';
const emailsUsed = [];
const cleanupUsers = [];
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const sent = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  if (/api\.resend\.com/.test(String(url))) { try { sent.push(JSON.parse(String(init.body))); } catch { sent.push({}); } return json({ id: `em_${sent.length}` }); }
  return json({});
};
const mailTo = (addr) => sent.filter((m) => [].concat(m.to || []).includes(addr));
const linkToken = (m) => decodeURIComponent((/verify-email\?token=([^"&\s<]+)/.exec(m?.html || '') || [])[1] || '');

function mkRes() {
  return { statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } };
}
let ipN = 1;
const nextIp = () => `198.51.103.${(ipN++ % 250) + 1}`;
async function call(handler, body, { ip = nextIp(), cookie, method = 'POST', headers = {} } = {}) {
  const req = { method, url: '/api/auth/x', query: {}, body, headers: { host: HOST, origin: `https://${HOST}`, 'x-real-ip': ip, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers } };
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}
const form = (email, password, extra = {}) => ({
  email, password, name: 'Sam Stranger', acceptedTermsVersion: CURRENT_TERMS_VERSION, acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
  acceptedAccountEmails: true, accountEmailsConsent: true, formToken: issueFormToken(Date.now() - 5000), ...extra,
});
const sessionCookie = (res) => { const c = [].concat(res.headers['set-cookie'] || []).find((x) => /^ivy_session=[^;]+/.test(x) && !/Max-Age=0/.test(x)); return c ? c.split(';')[0] : null; };
const hasSession = (res) => !!sessionCookie(res);
const userOf = async (email) => (await sql`SELECT id, email, confirm_required, email_verified_at, password_hash FROM users WHERE email = ${email} AND deleted_at IS NULL`).rows[0] || null;
const addr = (tag) => { const e = `proof-${tag}-${S}@example.com`; emailsUsed.push(e); return e; };
const quiet = () => sql`DELETE FROM rate_limits WHERE key LIKE 'signup%' OR key LIKE 'login:%' OR key LIKE 'verify-email:%' OR key LIKE 'forgot:%'`;
const STRANGER_PW = 'the-strangers-password-1';
const HER_PW = 'her-own-password-22';

async function main() {
  await ensureSchemaApplied();
  await quiet();

  // A business that has her on its client list, with an invoice-bearing record.
  const ownerId = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`proof-owner-${S}@example.com`}, 'x', 'Studio Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  cleanupUsers.push(ownerId);
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status, trial_ends_at, onboarded_at) VALUES (${ownerId}, 'active', NULL, NOW()) RETURNING id`).rows[0].id;
  const mkClient = async (email) => (await sql`INSERT INTO clients (workspace_id, name, email) VALUES (${wid}, 'Vera Victim', ${email}) RETURNING id`).rows[0].id;
  const linkedTo = async (clientId) => (await sql`SELECT user_id FROM clients WHERE id = ${clientId}`).rows[0].user_id;
  // What the client portal would show this account (it links records by confirmed email).
  const portal = async (email) => { const u = (await sql`SELECT id, email, email_verified_at FROM users WHERE email = ${email}`).rows[0]; return myClientIds(u); };

  // ════════════════════════════════════════════════════════════════
  console.log('\n[1] a stranger signs up with her address; she opens the email');
  const vera = addr('vera');
  const veraClient = await mkClient(vera);
  const rStranger = await call(signupHandler, form(vera, STRANGER_PW, { confirmFirst: true, mode: 'client' }));
  assert(rStranger.statusCode === 202 && mailTo(vera).length === 1, 'the sign-up is accepted and the email goes to her inbox');
  const veraLink = linkToken(mailTo(vera)[0]);
  // A mail scanner opens it first, then she does. Neither has the ticket.
  let v = await call(verifyHandler, { token: veraLink });
  assert(v.statusCode === 403 && v.body.code === 'password_required', `a mail scanner opening the link: nothing happens (${v.statusCode})`);
  v = await call(verifyHandler, { token: veraLink });
  assert(v.statusCode === 403 && v.body.code === 'password_required' && v.body.email === vera && !hasSession(v), 'she opens it: asked for the password the account was made with');
  assert(JSON.stringify(Object.keys(v.body).sort()) === '["code","email","error"]', 'and told nothing else about the account');
  let u = await userOf(vera);
  assert(u.email_verified_at === null && u.confirm_required === true, 'the account is still not confirmed');
  let li = await call(loginHandler, { email: vera, password: STRANGER_PW });
  assert(li.statusCode === 401 && !hasSession(li), `so the stranger's password does not sign in (${li.statusCode})`);
  let st = await call(statusHandler, { ticket: rStranger.body.ticket });
  assert(st.body.confirmed === false, "and the stranger's waiting screen is told nothing");
  assert((await portal(vera)).length === 0 && (await linkedTo(veraClient)) === null, 'her client record is not attached to it');
  v = await call(verifyHandler, { token: veraLink, password: 'what-she-guesses-9' });
  assert(v.statusCode === 400 && v.body.code === 'wrong_password' && (await userOf(vera)).email_verified_at === null, 'a password that is not the one it was made with confirms nothing');
  v = await call(verifyHandler, { token: veraLink, ticket: 'not-a-ticket' });
  assert(v.statusCode === 403, 'a made-up ticket is no help');
  assert((await sql`SELECT 1 FROM audit_events WHERE target_user_id = ${u.id} AND action = 'auth.verify_email.failed'`).rows.length === 1, 'the wrong password is on the audit trail');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[2] she takes the account for herself');
  await quiet();
  const reset = await createToken({ userId: u.id, kind: KIND_RESET, ttlMinutes: 30 });   // what "Reset your password" emails her
  const rs = await call(resetHandler, { token: reset, password: HER_PW });
  u = await userOf(vera);
  assert(rs.statusCode === 200 && !!u.email_verified_at && u.confirm_required === false, 'resetting the password from her inbox finishes the account');
  li = await call(loginHandler, { email: vera, password: STRANGER_PW });
  assert(li.statusCode === 401 && !hasSession(li), "the stranger's password is dead");
  li = await call(loginHandler, { email: vera, password: HER_PW });
  assert(li.statusCode === 200 && hasSession(li), 'hers signs in');
  assert((await portal(vera)).some((c) => c.clientId === veraClient) && (await linkedTo(veraClient)) === u.id, 'and now her client record is attached, to an account only she can open');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[3] the same for an account an older app made, signed in before confirming');
  const olga = addr('olga');
  const olgaClient = await mkClient(olga);
  // iPhone app versions up to 1.0.7 sign up with no confirmFirst flag, and
  // used to be signed in by the answer. That is closed: the answer is
  // "check your email" and carries no session.
  const rOld = await call(signupHandler, form(olga, STRANGER_PW), { headers: { 'x-client-platform': 'ios' } });
  assert(rOld.statusCode === 409 && rOld.body?.code === 'confirm_email' && !sessionCookie(rOld) && !rOld.body?.token && !rOld.body?.user,
    `a stranger signing up the older app's way is not signed in any more (${rOld.statusCode})`);
  // Accounts made that way before it was closed are still out there: a
  // stranger holding a session on an address they never confirmed, the row
  // never marked "confirm first". The rest of this section is one of those.
  const olgaRow = await userOf(olga);
  await sql`UPDATE users SET confirm_required = FALSE WHERE id = ${olgaRow.id}`;
  const strangerCookie = `ivy_session=${signSession(olgaRow.id)}`;
  let me = await call(meHandler, undefined, { cookie: strangerCookie, method: 'GET' });
  assert(me.statusCode === 200 && !me.body.user.email_verified_at, 'the stranger is signed in to an unconfirmed account (as the older answer left it)');
  const olgaLink = linkToken(mailTo(olga).find((m) => /verify-email\?token=/.test(m.html || '')));
  assert(!!olgaLink, 'and the confirmation email goes to her inbox');
  v = await call(verifyHandler, { token: olgaLink });
  let o = await userOf(olga);
  assert(v.statusCode === 403 && o.email_verified_at === null, 'she opens it on her own phone: nothing is confirmed');
  assert((await portal(olga)).length === 0 && (await linkedTo(olgaClient)) === null, 'so the stranger sees none of her records');
  me = await call(meHandler, undefined, { cookie: strangerCookie, method: 'GET' });
  assert(me.statusCode === 200 && !me.body.user.email_verified_at, 'the stranger is still only in an empty, unconfirmed account');
  await new Promise((r) => setTimeout(r, 1100));   // sessions are dated to the second
  const reset2 = await createToken({ userId: o.id, kind: KIND_RESET, ttlMinutes: 30 });
  await call(resetHandler, { token: reset2, password: HER_PW });
  invalidateUserCache(o.id);
  me = await call(meHandler, undefined, { cookie: strangerCookie, method: 'GET' });
  assert(me.statusCode === 401, `once she resets the password the stranger is signed out (${me.statusCode})`);
  // A session from before the password change is no longer proof either.
  const olgaLink2 = await createToken({ userId: o.id, kind: KIND_VERIFY, ttlMinutes: 60 });
  v = await call(verifyHandler, { token: olgaLink2 }, { cookie: strangerCookie });
  assert(v.statusCode === 403 && (await userOf(olga)).email_verified_at === null, "and the stranger's old session cannot confirm a later link");
  v = await call(verifyHandler, { token: olgaLink2, password: STRANGER_PW });
  assert(v.statusCode === 400, "nor can the stranger's old password");
  v = await call(verifyHandler, { token: olgaLink2, password: HER_PW });
  assert(v.statusCode === 200 && !!(await userOf(olga)).email_verified_at && (await portal(olga)).some((c) => c.clientId === olgaClient), 'she can, with her own');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[4] what counts as showing you made the account');
  await quiet();
  // (a) the browser that signed up holds the ticket
  const tina = addr('tina');
  const rTina = await call(signupHandler, form(tina, HER_PW, { confirmFirst: true }));
  v = await call(verifyHandler, { token: linkToken(mailTo(tina)[0]), ticket: rTina.body.ticket });
  assert(v.statusCode === 200 && v.body.confirmed === true && v.body.signedIn === true && hasSession(v), 'the browser that signed up: confirmed and signed straight in, no password asked');
  // (b) the password, typed where the link was opened
  const pam = addr('pam');
  const rPam = await call(signupHandler, form(pam, HER_PW, { confirmFirst: true }));
  v = await call(verifyHandler, { token: linkToken(mailTo(pam)[0]), password: HER_PW });
  assert(v.statusCode === 200 && v.body.confirmed === true && v.body.signedIn === false && !hasSession(v), 'another device, with the password: confirmed');
  st = await call(statusHandler, { ticket: rPam.body.ticket });
  li = await call(loginHandler, { email: pam, password: HER_PW });
  assert(st.body.confirmed === true && li.statusCode === 200, 'and the place she signed up carries on by itself');
  assert(mailTo(pam).some((m) => !/Finish creating/.test(m.subject)), 'the welcome email goes out');
  // (c) signed in to the account here: an account an older app made (it
  // was signed in by the sign-up answer, before confirming) whose owner
  // opens the link, or taps "send it again" from inside, where they are
  // signed in. Sign-up gives no session now, so this one is put in that state.
  const sid = addr('sid');
  const rSid = await call(signupHandler, form(sid, HER_PW), { headers: { 'x-client-platform': 'ios' } });
  const sidUser = await userOf(sid);
  assert(rSid.statusCode === 409 && !sessionCookie(rSid) && !!sidUser, 'an older app\'s sign-up makes the account and signs nobody in');
  await sql`UPDATE users SET confirm_required = FALSE WHERE id = ${sidUser.id}`;
  const sidCookie = `ivy_session=${signSession(sidUser.id)}`;
  const sidLink = linkToken(mailTo(sid).find((m) => /verify-email\?token=/.test(m.html || '')));
  v = await call(verifyHandler, { token: sidLink }, { cookie: `ivy_session=${signSession(cleanupUsers[0])}` });
  assert(v.statusCode === 403, 'signed in as somebody else: not proof');
  v = await call(verifyHandler, { token: sidLink }, { cookie: `ivy_session=${signSession(sidUser.id, { imp: cleanupUsers[0] })}` });
  assert(v.statusCode === 403 && (await userOf(sid)).email_verified_at === null, 'an operator "viewing as" the account: not proof');
  v = await call(verifyHandler, { token: sidLink }, { cookie: sidCookie });
  assert(v.statusCode === 200 && !!(await userOf(sid)).email_verified_at, 'signed in to the account itself: confirmed, no password asked');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[5] the password step is paced and gives nothing away');
  await quiet();
  const gus = addr('gus');
  await call(signupHandler, form(gus, HER_PW, { confirmFirst: true }));
  const gusLink = linkToken(mailTo(gus)[0]);
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call(verifyHandler, { token: gusLink, password: `guess-number-${i}` })).statusCode);
  assert(codes.slice(0, 5).every((c) => c === 400) && codes[5] === 429, `five tries a minute, then a pause (${codes.join(',')})`);
  v = await call(verifyHandler, { token: gusLink, password: HER_PW });
  assert(v.statusCode === 429 && (await userOf(gus)).email_verified_at === null, 'the pause holds even for the right password');
  await quiet();
  const gusRow = await userOf(gus);
  v = await call(verifyHandler, { token: gusLink });
  const said = JSON.stringify(v.body) + JSON.stringify(v.headers);
  assert(!said.includes(gusRow.password_hash) && !/password_hash|password_changed_at/.test(said), 'no answer carries the stored password');
  v = await call(verifyHandler, { token: gusLink, password: HER_PW });
  assert(v.statusCode === 200 && v.body.confirmed === true && !/password_hash|password_changed_at/.test(JSON.stringify(v.body)), 'failed tries do not use the link up: the right password still finishes it');
  v = await call(verifyHandler, { token: 'made-up-token', password: HER_PW });
  assert(v.statusCode === 401, 'a password without a real link does nothing');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[6] an address that is already confirmed has nothing to prove');
  const again = await call(verifyHandler, { token: gusLink });
  assert(again.statusCode === 200 && again.body.alreadyVerified === true && !hasSession(again), 'a second tap on a used link is a friendly no-op, and signs nobody in');
  const spare = await createToken({ userId: gusRow.id, kind: KIND_VERIFY, ttlMinutes: 60 });
  v = await call(verifyHandler, { token: spare });
  assert(v.statusCode === 200 && !hasSession(v) && !/password_hash/.test(JSON.stringify(v.body)), 'a spare link for a confirmed account changes nothing and asks nothing');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[7] the page');
  const page = read('src/features/auth/VerifyEmailPage.jsx');
  assert(/password: typed \|\| undefined/.test(page) && /code === 'password_required' \|\| code === 'wrong_password'/.test(page) && /setStatus\('password'\)/.test(page), 'the page asks for the password when the server says so, and again after a wrong one');
  const step = page.slice(page.indexOf("{status === 'password' && ("), page.indexOf("{(status === 'ok' || status === 'already') && ("));
  const copy = step.replace(/\s+/g, ' ');
  assert(/enter the password you chose when you signed up\./.test(copy) && /Reset your password/.test(copy) && /\/forgot-password/.test(copy) && /Did not sign up for Ivy\? You can close this page\. Nothing has been confirmed\./.test(copy),
    'it says what to do, how to carry on without the password, and what to do if this was not you');
  assert(!/[–—]/.test(step) && /autoComplete="current-password"/.test(step), 'plain words, and the password field works with password managers');
  assert(/params\.get\('email'\)/.test(read('src/features/auth/ForgotPasswordPage.jsx')), '"Reset your password" arrives with her address filled in');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const e of emailsUsed) {
    const rows = (await sql`SELECT id FROM users WHERE LOWER(email) = ${e}`.catch(() => ({ rows: [] }))).rows;
    for (const row of rows) cleanupUsers.push(row.id);
  }
  for (const id of cleanupUsers) { await sql`DELETE FROM workspaces WHERE owner_id = ${id}`.catch(() => {}); await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {}); }
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%' OR key LIKE 'login:%' OR key LIKE 'verify-email:%' OR key LIKE 'forgot:%'`.catch(() => {});
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
