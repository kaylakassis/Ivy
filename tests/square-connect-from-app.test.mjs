// "?from=app" on the Square connect link is honoured only for the app.
//
// The connect link is tied to the browser that asked for it (a cookie the
// callback must see again), except for the iPhone app, which finishes in
// the phone's browser and cannot carry one. The exception was switched on
// by a word in the address, so a signed-in owner could add ?from=app in an
// ordinary browser and get a link that works in ANY browser: one to send
// to another merchant, whose Square account would then be connected to the
// sender's business.
//
//   [1] a browser session asking with ?from=app gets the browser-tied link
//   [2] that link, opened in someone else's browser, connects nothing
//   [3] the app (signed in with its token) still gets the app link, and it
//       still finishes without a cookie
//
// Run: node --import ./tests/bootstrap.mjs ./tests/square-connect-from-app.test.mjs
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
process.env.SQUARE_APPLICATION_ID = 'sq0idp-test';
process.env.SQUARE_APPLICATION_SECRET = 'sq0csp-test';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { outbound } from './_lib/outbound.mjs';
import squareInit from '../api/finance/square-oauth-init.js';
import squareCallback from '../api/finance/square-oauth-callback.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// Square: count token exchanges; none of them succeeds (nothing here needs
// a finished connection, only whether the exchange was attempted).
let exchanges = 0;
const square = (url) => {
  if (url.pathname.includes('/oauth2/token')) { exchanges++; return { status: 500, body: {} }; }
  return { status: 404, body: {} };
};
outbound.answer('connect.squareupsandbox.com', square);
outbound.answer('connect.squareup.com', square);

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    writeHead(c, h) { this.statusCode = c; for (const [k, v] of Object.entries(h || {})) this.headers[k.toLowerCase()] = v; return this; },
    json(o) { this.body = o; return this; },
    end(s) { if (s !== undefined) this.body = s; return this; },
  };
}
const req = ({ query = {}, headers = {} } = {}) => ({ method: 'GET', query, body: {}, headers: { host: 'www.joinivy.ai', ...headers } });
const stateOf = (r) => {
  const url = r.body?.url || r.headers.location || '';
  try { return jwt.verify(new URL(url).searchParams.get('state'), process.env.JWT_SECRET); } catch { return null; }
};
const rawState = (r) => new URL(r.body?.url || r.headers.location).searchParams.get('state');
const squareMerchant = async (wid) => (await sql`SELECT square_merchant_id FROM finance_settings WHERE workspace_id = ${wid}`).rows[0]?.square_merchant_id || null;

async function run() {
  await ensureSchemaApplied();
  const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const uid = (await sql`INSERT INTO users (email, password_hash, name, terms_version, terms_accepted_at, email_verified_at)
    VALUES (${`sqapp-${S}@example.com`}, 'x', 'Sender', '2026-05-05', NOW(), NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, 'Sender Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const token = signSession(uid);

  console.log('\n[1] a browser session asks with ?from=app');
  let r = mkRes();
  await squareInit(req({ query: { from: 'app', mode: 'json' }, headers: { cookie: `ivy_session=${token}` } }), r);
  let st = stateOf(r);
  assert(r.statusCode === 200 && !!st, `a link comes back (${r.statusCode})`);
  assert(st?.from !== 'app', `it is not the app kind of link (from=${st?.from})`);
  const nonce = /sq_state=([^;]+)/.exec(String(r.headers['set-cookie'] || ''))?.[1];
  assert(!!nonce && st?.nonce === crypto.createHash('sha256').update(nonce).digest('hex'), 'it is tied to this browser by the cookie');
  const browserState = rawState(r);
  r = mkRes();
  await squareInit(req({ query: { from: 'app' }, headers: { cookie: `ivy_session=${token}` } }), r);
  st = stateOf(r);
  assert(r.statusCode === 302 && st?.from !== 'app' && !!st?.nonce, 'the same for a plain link click with ?from=app');

  console.log('\n[2] that link opened in another merchant\'s browser');
  r = mkRes();
  await squareCallback(req({ query: { code: 'victim_code', state: browserState } }), r);
  assert(r.statusCode === 302 && /square=error/.test(r.headers.location || ''), `refused (${r.headers.location})`);
  assert(exchanges === 0, 'their approval is never exchanged for access');
  assert((await squareMerchant(wid)) === null, 'nothing was connected to the sender\'s business');

  console.log('\n[3] the app, signed in with its token');
  r = mkRes();
  await squareInit(req({ query: { from: 'app', mode: 'json' },
    headers: { authorization: `Bearer ${token}`, 'x-client-platform': 'ios', origin: 'capacitor://localhost' } }), r);
  st = stateOf(r);
  assert(r.statusCode === 200 && st?.from === 'app' && st?.wid === wid && st?.uid === uid, `gets the app link (${r.statusCode}, from=${st?.from})`);
  assert(!r.headers['set-cookie'], 'with no cookie to carry');
  const appState = rawState(r);
  const before = exchanges;
  r = mkRes();
  await squareCallback(req({ query: { code: 'own_code', state: appState } }), r);
  assert(exchanges === before + 1 && /\/connected\?square=/.test(r.headers.location || ''), `and it finishes in the phone browser without a cookie (${r.headers.location})`);

  await sql`DELETE FROM finance_settings WHERE workspace_id = ${wid}`;
  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
