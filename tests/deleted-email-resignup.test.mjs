// A deleted account must never squat its email. Deletion paths mangle the
// address to free it, but a legacy or partially-failed delete can leave a
// soft-deleted row holding the original email - and signup used to answer
// "Email already in use" for that ghost. Signup now self-heals: if the
// squatting row is soft-deleted, its email is mangled inline and the new
// signup proceeds. Live accounts are still protected.
//
// Sign-up answers "check your email" (202) whatever was typed and signs
// nobody in, so "succeeds" is read from what it made: a new account that
// the emailed link finishes. For a live address the answer is the same 202
// and nothing is made or changed.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/deleted-email-resignup.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../api/_lib/legal.js';
import signupHandler from '../api/auth/signup.js';
import { finishSignup } from './_lib/signup.mjs';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

let ipCounter = 0;
const nextIp = () => `198.51.100.${30 + (++ipCounter % 200)}`;

function makeRes() {
  return {
    statusCode: 200, headers: {}, body: null,
    setHeader(k, v) {
      const key = k.toLowerCase();
      if (key === 'set-cookie') { (this.headers[key] ||= []).push(v); }
      else this.headers[key] = v;
    },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    writeHead(c, h) { this.statusCode = c; if (h) for (const [k, v] of Object.entries(h)) this.setHeader(k, v); },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s; return this; },
  };
}
const HOST = 'localhost:3000';
function makeReq(body) {
  return {
    method: 'POST', url: '/test', query: {}, body,
    headers: {
      'content-type': 'application/json',
      origin: `http://${HOST}`,
      host: HOST,
      'x-forwarded-for': nextIp(),
    },
  };
}
const signupBody = (email, name) => ({
  email, name, password: 'sufficiently-long-pass-123',
  acceptedTermsVersion: CURRENT_TERMS_VERSION,
  acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
  confirmFirst: true,   // the website's form: 202 "check your email" + a ticket
});
const checkEmailAnswer = (res) => res.statusCode === 202 && res.body?.checkEmail === true && typeof res.body?.ticket === 'string';
const liveRows = async (email) => (await sql`SELECT id, name, password_hash FROM users WHERE LOWER(email) = ${email} AND deleted_at IS NULL`).rows;
// Opening the emailed link in the browser that signed up.
const openLink = (email, res) => finishSignup({ email, ticket: res.body?.ticket, headers: { host: HOST } });

const EMAIL = `resignup-ghost-${Date.now()}@example.com`;
const EMAIL_LIVE = `resignup-live-${Date.now()}@example.com`;

async function cleanup() {
  for (const pat of [`resignup-ghost-%`, `resignup-live-%`]) {
    const { rows } = await sql.query(
      `SELECT id FROM users WHERE email LIKE '${pat}' OR email LIKE '%+deleted-%'`);
    for (const r of rows) {
      await sql`DELETE FROM workspaces WHERE owner_id = ${r.id}`.catch(() => {});
      await sql`DELETE FROM users WHERE id = ${r.id}`.catch(() => {});
    }
  }
}

async function run() {
  try {
    await ensureSchemaApplied();

    console.log('\n[1] first signup succeeds');
    let res = makeRes();
    await signupHandler(makeReq(signupBody(EMAIL, 'Ghost One')), res);
    let done = await openLink(EMAIL, res);
    assert(checkEmailAnswer(res) && done.body?.signedIn === true, `first signup OK (got ${res.statusCode}, link ${done.statusCode})`);
    const firstId = done.body?.user?.id;

    console.log('\n[2] stuck ghost: soft-deleted WITHOUT the email mangle');
    await sql`UPDATE users SET deleted_at = NOW() WHERE id = ${firstId}`;

    console.log('\n[3] re-signup with the same email self-heals and succeeds');
    res = makeRes();
    await signupHandler(makeReq(signupBody(EMAIL, 'Ghost Two')), res);
    assert(checkEmailAnswer(res),
      `re-signup accepted (got ${res.statusCode}: ${JSON.stringify(res.body?.error || '')})`);
    const secondId = (await liveRows(EMAIL))[0]?.id;
    assert(secondId && secondId !== firstId, 'a brand-new user row was created');
    done = await openLink(EMAIL, res);
    assert(done.statusCode === 200 && done.body?.signedIn === true && done.body?.user?.id === secondId,
      `and its emailed link finishes the new account, so the ghost did not swallow the sign-up (got ${done.statusCode})`);

    const ghost = (await sql`SELECT email, deleted_at FROM users WHERE id = ${firstId}`).rows[0];
    assert(ghost && /\+deleted-/.test(ghost.email), `ghost row's email was mangled (${ghost?.email})`);
    const owner = (await sql`SELECT id FROM users WHERE email = ${EMAIL}`).rows[0];
    assert(owner?.id === secondId, 'the new user now owns the original email');

    console.log('\n[4] a LIVE account still blocks its email');
    res = makeRes();
    await signupHandler(makeReq(signupBody(EMAIL_LIVE, 'Live A')), res);
    done = await openLink(EMAIL_LIVE, res);
    assert(checkEmailAnswer(res) && done.body?.signedIn === true, 'live account created');
    const liveA = (await liveRows(EMAIL_LIVE))[0];
    res = makeRes();
    await signupHandler(makeReq({ ...signupBody(EMAIL_LIVE, 'Live B'), password: 'a-different-long-pass-456' }), res);
    // The answer is the same as for a free address (it must not say the
    // address is taken); what shows the block is that nothing was made.
    assert(checkEmailAnswer(res) && !/already|in use|exists/i.test(JSON.stringify(res.body)), `duplicate live email gets the plain "check your email" answer (got ${res.statusCode})`);
    const after = await liveRows(EMAIL_LIVE);
    assert(after.length === 1 && after[0].id === liveA?.id && after[0].name === 'Live A' && after[0].password_hash === liveA?.password_hash,
      'and makes no second account: the live one is untouched, name and password');
    const all = (await sql`SELECT id FROM users WHERE email LIKE ${`${EMAIL_LIVE.split('@')[0]}%`}`).rows;
    assert(all.length === 1, 'nor was the live account pushed aside like a ghost');
    done = await openLink(EMAIL_LIVE, res);
    assert(!done.cookie && done.body?.signedIn !== true, 'the second sign-up cannot be signed in from its answer');
  } catch (err) {
    console.error('Fatal:', err.message, err.stack);
    fail++;
  } finally {
    await cleanup();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run();
