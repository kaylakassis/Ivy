// Nobody is signed in to an account on an email they have not confirmed,
// whatever the request says about where it comes from.
//
// iPhone app versions up to 1.0.7 expected the sign-up answer itself to
// sign them in. The only thing that marked a request as one of theirs was
// a header anyone can send, so anyone could have that answer: a signed-in
// account on somebody else's address, and "already has an account" for
// addresses that were taken.
//
//   [1] a request made the way the older app makes it gets no session
//   [2] and learns nothing about whether the address had an account
//   [3] the account cannot be signed in to until the link is opened
//   [4] the older app's own path still ends well: confirm, then sign in
//   [5] the website and the current app are answered as before
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-signup-older-app.test.mjs
process.env.APP_URL = 'https://www.joinivy.ai';
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_older_app';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../api/_lib/legal.js';
import { issueFormToken } from '../api/_lib/humanCheck.js';
import { hashPassword } from '../api/_lib/auth.js';
import signupHandler from '../api/auth/signup.js';
import loginHandler from '../api/auth/login.js';
import meHandler from '../api/me/index.js';
import { finishSignup } from './_lib/signup.mjs';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const HOST = 'www.joinivy.ai';
const emailsUsed = [];

const sent = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  if (/api\.resend\.com/.test(String(url))) { try { sent.push(JSON.parse(String(init.body))); } catch { sent.push({}); } return json({ id: `em_${sent.length}` }); }
  return json({});
};
const mailTo = (addr) => sent.filter((m) => [].concat(m.to || []).includes(addr));

function mkRes() {
  return { statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } };
}
let ipN = 1;
const nextIp = () => `198.51.100.${(ipN++ % 250) + 1}`;
async function call(handler, body, { ip = nextIp(), headers = {}, method = 'POST' } = {}) {
  const req = { method, url: '/api/auth/x', query: {}, body, headers: { host: HOST, origin: `https://${HOST}`, 'x-real-ip': ip, 'content-type': 'application/json', ...headers } };
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}
// What an iPhone app up to 1.0.7 sends: its platform header, its own
// origin, and a form with no confirmFirst (and no page-open token).
const OLDER_APP = { 'x-client-platform': 'ios', origin: 'capacitor://localhost' };
const olderForm = (email, password, extra = {}) => ({
  email, password, name: 'Olive Older', mode: 'owner', acceptedTermsVersion: CURRENT_TERMS_VERSION, acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
  acceptedAccountEmails: true, ...extra,
});
const webForm = (email, password) => ({ ...olderForm(email, password), formToken: issueFormToken(Date.now() - 5000), confirmFirst: true });
const sessionCookie = (res) => [].concat(res.headers['set-cookie'] || []).find((c) => /^ivy_session=[^;]+/.test(c) && !/Max-Age=0/.test(c)) || null;
const userOf = async (email) => (await sql`SELECT id, confirm_required, email_verified_at, password_hash FROM users WHERE email = ${email} AND deleted_at IS NULL`).rows[0] || null;
const addr = (tag) => { const e = `older-${tag}-${S}@example.com`; emailsUsed.push(e); return e; };
const PW = 'a-good-password-123';

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%' OR key LIKE 'login:%'`;

  console.log('\n[1] no session for an address nobody confirmed');
  const victim = addr('victim');   // somebody else's address, typed by a stranger
  const r1 = await call(signupHandler, olderForm(victim, PW), { headers: OLDER_APP });
  assert(!sessionCookie(r1), 'the answer sets no session cookie');
  assert(!r1.body?.token, 'and carries no session token');
  assert(!r1.body?.user, 'and no account details');
  const u1 = await userOf(victim);
  assert(!!u1 && u1.confirm_required === true && !u1.email_verified_at, 'the account waits, unconfirmed, for the link to be opened');
  assert(mailTo(victim).length === 1 && /verify-email\?token=/.test(mailTo(victim)[0].html || ''), 'the link goes to the inbox, which only its owner reads');
  // What the stranger would have done next with the session they used to get.
  const stolen = r1.body?.token || (sessionCookie(r1) || '').split(';')[0].replace(/^ivy_session=/, '');
  const me = await call(meHandler, undefined, { method: 'GET', headers: stolen ? { ...OLDER_APP, authorization: `Bearer ${stolen}` } : OLDER_APP });
  assert(me.statusCode === 401, `nothing they hold opens the account (${me.statusCode})`);

  console.log('\n[2] nothing about whether the address was taken');
  const taken = addr('taken');
  const takenHash = await hashPassword('the-real-owners-password-9');
  await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, signup_role) VALUES (${taken}, ${takenHash}, 'Tina Taken', NOW(), ${CURRENT_TERMS_VERSION}, 'owner')`;
  const fresh = addr('fresh');
  const rFresh = await call(signupHandler, olderForm(fresh, PW), { headers: OLDER_APP });
  const rTaken = await call(signupHandler, olderForm(taken, PW), { headers: OLDER_APP });
  assert(rFresh.statusCode === rTaken.statusCode, `a new address and a taken one get the same status (${rFresh.statusCode}, ${rTaken.statusCode})`);
  assert(JSON.stringify(rFresh.body) === JSON.stringify(rTaken.body), 'and the same words, letter for letter');
  assert(rTaken.body?.code !== 'email_taken' && !/already/i.test(JSON.stringify(rTaken.body || {})), 'neither says "already has an account"');
  assert((await userOf(taken)).password_hash === takenHash, 'the account that was already there is untouched');
  assert(mailTo(taken).some((m) => /already have an Ivy account/i.test(m.subject || '')), 'its owner is told by email that someone tried');
  const codes = [];
  const oneIp = nextIp();
  for (let i = 0; i < 6; i++) {
    await sql`DELETE FROM rate_limits WHERE key = ${`signup:ip:${oneIp}`}`;   // only the general sign-up cap may slow this down
    codes.push((await call(signupHandler, olderForm(taken, PW), { ip: oneIp, headers: OLDER_APP })).statusCode);
  }
  assert(new Set(codes).size === 1 && codes[0] === rFresh.statusCode, `asking again and again never changes the answer (${codes.join(',')})`);

  console.log('\n[3] no sign-in until the link is opened');
  let li = await call(loginHandler, { email: victim, password: PW }, { headers: OLDER_APP });
  assert(li.statusCode === 401 && !li.body?.token && !sessionCookie(li), `signing in with the password just chosen is refused like a wrong password (${li.statusCode})`);

  console.log('\n[4] the older app: told what to do, and it works');
  const mine = addr('mine');
  const r4 = await call(signupHandler, olderForm(mine, PW), { headers: OLDER_APP });
  // The older app shows the words of a refused request on its sign-up screen.
  assert(r4.statusCode >= 400 && r4.statusCode < 500, `the answer is one the older app puts on the screen (${r4.statusCode})`);
  assert(typeof r4.body?.error === 'string' && /check your email/i.test(r4.body.error) && /sign in/i.test(r4.body.error), `and it says to open the email, then sign in ("${r4.body?.error}")`);
  assert(typeof r4.body?.error === 'string' && !/[–—]/.test(r4.body.error), 'in plain words, no dashes');
  // The person opens the link in the phone's browser and types the password they chose.
  const done = await finishSignup({ email: mine, password: PW, headers: { host: HOST } });
  assert(done.statusCode === 200 && done.body?.confirmed === true && done.body?.signedIn === false, 'opening the link (with the password) confirms the address');
  li = await call(loginHandler, { email: mine, password: PW }, { headers: OLDER_APP });
  assert(li.statusCode === 200 && typeof li.body?.token === 'string' && li.body.user?.email === mine, 'then the older app signs in with the email and password');
  const me4 = await call(meHandler, undefined, { method: 'GET', headers: { ...OLDER_APP, authorization: `Bearer ${li.body?.token}` } });
  assert(me4.statusCode === 200, 'and the account opens');

  console.log('\n[5] the website and the current app, as before');
  const web = addr('web');
  const r5 = await call(signupHandler, webForm(web, PW));
  assert(r5.statusCode === 202 && r5.body?.checkEmail === true && typeof r5.body?.ticket === 'string' && !sessionCookie(r5), 'the website gets "check your email" and a ticket');
  const app = addr('app');
  const r6 = await call(signupHandler, webForm(app, PW), { headers: OLDER_APP });
  assert(r6.statusCode === 202 && r6.body?.checkEmail === true && typeof r6.body?.ticket === 'string' && !r6.body?.token, 'so does the current app (it sends confirmFirst)');
  const fin = await finishSignup({ email: app, ticket: r6.body?.ticket, headers: { host: HOST, ...OLDER_APP } });
  assert(fin.statusCode === 200 && fin.body?.signedIn === true && typeof fin.body?.token === 'string', 'and opening the link where it signed up signs it straight in');
}

main().catch((e) => { fail++; console.error('CRASH', e); }).finally(async () => {
  try {
    for (const e of emailsUsed) {
      const { rows } = await sql`SELECT id FROM users WHERE email = ${e}`;
      for (const u of rows) {
        await sql`DELETE FROM workspaces WHERE owner_id = ${u.id}`.catch(() => {});
        await sql`DELETE FROM users WHERE id = ${u.id}`.catch(() => {});
      }
    }
    await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%' OR key LIKE 'login:%' OR key LIKE 'verify-email%'`.catch(() => {});
  } catch { /* cleanup is best effort */ }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
