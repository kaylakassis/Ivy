// "Origin: null" is not "no Origin".
//
// Every endpoint that changes something runs requireSameOrigin first. A
// request with neither an Origin nor a Referer header is let through (a
// script, the phone app, a server). Browsers send the literal header
// "Origin: null" from places that have no origin of their own, such as a
// sandboxed frame or a data: page, and a hostile page can post a form
// from one while telling the browser to send no Referer. That request was
// read as "no Origin" and let through, so the page could post the
// attacker's own email and password to sign-in and leave the visitor
// signed in to the attacker's account.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/origin-null.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import { requireSameOrigin } from '../api/_lib/security.js';
import loginHandler from '../api/auth/login.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const HOST = 'app.example.test';
function check(headers, method = 'POST') {
  const res = mockRes();
  const allowed = requireSameOrigin({ method, url: '/api/x', headers: { host: HOST, ...headers } }, res);
  return { allowed, status: res.statusCode, body: res.body };
}

async function run() {
  await ensureSchemaApplied();

  console.log('\n[1] an Origin header that names no site is refused');
  let r = check({ origin: 'null' });
  assert(r.allowed === false && r.status === 403, `"Origin: null" with no Referer → 403 (${r.status})`);
  for (const o of ['null', 'NULL', ' null ', 'about:blank', 'file://', 'data:text/html,x', 'garbage', 'undefined']) {
    r = check({ origin: o });
    assert(r.allowed === false && r.status === 403, `Origin "${o.trim()}" → 403`);
  }
  r = check({ origin: 'null', referer: 'https://evil.example/page' });
  assert(r.allowed === false, '"Origin: null" with a Referer from another site → 403');
  r = check({ origin: 'null', 'x-client-platform': 'ios' });
  assert(r.allowed === false, 'saying "I am the phone app" does not get it through');
  for (const m of ['PATCH', 'PUT', 'DELETE']) {
    r = check({ origin: 'null' }, m);
    assert(r.allowed === false, `${m} too`);
  }

  console.log('\n[2] everything that worked still works');
  assert(check({ origin: `https://${HOST}` }).allowed === true, 'the app itself (Origin is this site)');
  assert(check({ referer: `https://${HOST}/settings` }).allowed === true, 'a request with only a Referer from this site');
  assert(check({}).allowed === true, 'no Origin and no Referer (a script, a server)');
  assert(check({ origin: '' }).allowed === true, 'an empty Origin header is no Origin header');
  assert(check({ origin: 'null', referer: `https://${HOST}/book/somebody` }).allowed === true,
    'our own page shown inside a sandboxed frame on a customer site (Origin null, Referer this site)');
  assert(check({ origin: 'capacitor://localhost', 'x-client-platform': 'ios' }).allowed === true, 'the iPhone app');
  assert(check({ origin: 'https://localhost', 'x-client-platform': 'android' }).allowed === true, 'the Android app');
  assert(check({ origin: 'null' }, 'GET').allowed === true, 'reading (GET) is never blocked by this check');
  r = check({ origin: 'https://evil.example' });
  assert(r.allowed === false && r.status === 403, 'another site is refused, as before');
  r = check({ origin: 'https://localhost' });
  assert(r.allowed === false, 'a localhost page without the app marker is refused, as before');

  console.log('\n[3] the real sign-in endpoint');
  const email = `origin-null-${Date.now()}@example.com`;
  const PW = 'Correct-horse-battery-9!';
  await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${email}, ${await hashPassword(PW)}, 'Origin Null', NOW())`;
  const ip = `198.18.90.${Math.floor(Math.random() * 200) + 10}`;
  const login = async (headers) => { const res = mockRes(); await loginHandler({ method: 'POST', url: '/api/auth/login', query: {}, body: { email, password: PW },
    headers: { 'content-type': 'application/json', host: 'localhost:3000', 'x-real-ip': ip, 'user-agent': 'test', ...headers } }, res); return res; };
  let res = await login({ origin: 'null' });
  assert(res.statusCode === 403 && !res.headers['set-cookie'], `a form posted from a sandboxed frame cannot sign anyone in (${res.statusCode})`);
  res = await login({ origin: 'http://localhost:3000' });
  assert(res.statusCode === 200 && !!res.body?.user, `signing in from the app works (${res.statusCode})`);

  await sql`DELETE FROM rate_limits WHERE key LIKE ${`login:%${ip}%`}`;
  await sql`DELETE FROM users WHERE email = ${email}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
