// Admin > Readiness > "Send a test error" (api/admin/error-test.js).
//
// The only way to know that server errors reach the crash reporter is to
// send one and look. This checks that the button sends a real report through
// the same sender a real fault uses, that it says truthfully how the service
// answered, and that only an operator can press it.
//
// Run: node --import ./tests/bootstrap.mjs tests/admin-error-test.test.mjs
import http from 'node:http';
import { readFileSync } from 'node:fs';
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
process.env.SUPER_ADMIN_EMAIL = `errtest-ops-${S}@example.com`;

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { _resetCrashReportPause, sendCrashReport, sendCrashReportDetailed } = await import('../api/_lib/crashReport.js');
const handler = (await import('../api/admin/error-test.js')).default;

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const received = [];
let answer = { status: 200, headers: {} };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    received.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const DSN = `http://publickey123@127.0.0.1:${server.address().port}/4507`;

const mkRes = () => { const r = { statusCode: 200, headers: {}, body: undefined }; r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; }; r.getHeader = (k) => r.headers[k.toLowerCase()]; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.end = () => r; return r; };
const call = async ({ method = 'POST', cookie, origin = 'http://localhost:3000' } = {}) => {
  const req = { method, url: '/api/admin/error-test', query: {}, body: {}, headers: { host: 'localhost:3000', ...(origin ? { origin } : {}), 'content-type': 'application/json', 'user-agent': 'AdminBrowser/1', ...(cookie ? { cookie } : {}) }, socket: { remoteAddress: '127.0.0.1' } };
  const res = mkRes(); res.req = req; await handler(req, res); return res;
};
const savedDsn = process.env.SENTRY_DSN; const savedEnv = process.env.SENTRY_ENVIRONMENT;

try {
  await ensureSchemaApplied();
  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`errtest-owner-${S}@example.com`}, 'x', 'Owner', NOW()) RETURNING id`).rows[0];
  const ops = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type) VALUES (${process.env.SUPER_ADMIN_EMAIL}, 'x', 'Ops', NOW(), 'super_admin') RETURNING id`).rows[0];
  const ownerCookie = `ivy_session=${signSession(owner.id)}`; const opsCookie = `ivy_session=${signSession(ops.id)}`;
  await sql`DELETE FROM rate_limits WHERE key LIKE 'admin:error-test:%'`;
  process.env.SENTRY_DSN = DSN; process.env.SENTRY_ENVIRONMENT = 'staging';
  _resetCrashReportPause();

  console.log('\n[1] who can press it');
  let r = await call({});
  assert(r.statusCode >= 401 && r.statusCode <= 404 && received.length === 0, `someone not signed in cannot (${r.statusCode})`);
  r = await call({ cookie: ownerCookie });
  assert(r.statusCode >= 401 && r.statusCode <= 404 && received.length === 0, `a business owner cannot (${r.statusCode})`);
  r = await call({ cookie: opsCookie, method: 'GET' });
  assert(r.statusCode === 405 && received.length === 0, 'it cannot be triggered by just opening an address');
  r = await call({ cookie: opsCookie, origin: 'https://evil.example' });
  assert(r.statusCode === 403 && received.length === 0, 'nor by a form on another website');

  console.log('\n[2] what it sends and says');
  r = await call({ cookie: opsCookie });
  assert(r.statusCode === 200 && r.body.outcome === 'sent' && r.body.configured === true && r.body.environment === 'staging' && /^[0-9a-f]{32}$/.test(r.body.eventId) && /no-store/.test(r.headers['cache-control'] || ''), 'the operator gets "sent", the environment and an id to search for');
  const ev = received.length === 1 ? JSON.parse(received[0].body.split('\n')[2]) : {};
  const ex = ev.exception?.values?.at(-1) || {};
  assert(received.length === 1 && received[0].url.startsWith('/api/4507/envelope/?') && ev.event_id === r.body.eventId, 'exactly one report reached the service, under the id the operator was given');
  assert(ex.type === 'IvyTestError' && /Test error sent from the Ivy admin page/.test(ex.value) && /Nothing is broken/.test(ex.value) && ex.stacktrace?.frames?.length > 0, 'it is plainly labelled as a test and carries a stack');
  assert(ev.tags?.test === 'true' && ev.environment === 'staging' && ev.user?.id === String(ops.id) && ev.contexts?.request?.url === '/api/admin/error-test' && !JSON.stringify(ev).includes(process.env.SUPER_ADMIN_EMAIL), 'it is tagged as a test and names the operator by account number only, never by email');
  const audit = (await sql`SELECT meta FROM audit_events WHERE action = 'admin.error_test' AND actor_user_id = ${ops.id} ORDER BY created_at DESC LIMIT 1`.catch(() => ({ rows: [] }))).rows[0];
  assert(audit && audit.meta?.outcome === 'sent' && audit.meta?.eventId === r.body.eventId, 'the press is written to the audit log with how it went');

  console.log('\n[3] it tells the truth when it does not work');
  received.length = 0;
  answer = { status: 401, headers: {} };
  r = await call({ cookie: opsCookie });
  assert(r.statusCode === 200 && r.body.outcome === 'refused' && received.length === 1, 'a refusal from the service is shown as refused, not as sent');
  answer = { status: 429, headers: { 'retry-after': '60' } };
  r = await call({ cookie: opsCookie });
  const again = await call({ cookie: opsCookie });
  assert(r.body.outcome === 'paused' && again.body.outcome === 'paused' && received.length === 2, 'a "too many" answer is shown as paused, and the next press is held back');
  _resetCrashReportPause();
  answer = { status: 200, headers: {} };
  process.env.SENTRY_DSN = 'http://k@127.0.0.1:9/1';
  r = await call({ cookie: opsCookie });
  assert(r.statusCode === 200 && r.body.outcome === 'failed' && r.body.configured === true, 'a service that cannot be reached is shown as failed');
  delete process.env.SENTRY_DSN;
  r = await call({ cookie: opsCookie });
  assert(r.statusCode === 200 && r.body.outcome === 'off' && r.body.configured === false && r.body.eventId === null, 'with no DSN it says reporting is off');
  process.env.SENTRY_DSN = 'not-a-dsn';
  r = await call({ cookie: opsCookie });
  assert(r.body.outcome === 'off' && r.body.configured === false, 'and the same for a DSN that is not a valid address');

  console.log('\n[4] it cannot be used to flood the service');
  process.env.SENTRY_DSN = DSN;
  received.length = 0;
  await sql`DELETE FROM rate_limits WHERE key LIKE 'admin:error-test:%'`;
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await call({ cookie: opsCookie })).statusCode);
  assert(codes.slice(0, 10).every((c) => c === 200) && codes.slice(10).every((c) => c === 429) && received.length === 10, `ten presses an hour go through and the rest are refused (${codes.join(',')})`);

  console.log('\n[5] the sender still answers both ways');
  _resetCrashReportPause();
  const detailed = await sendCrashReportDetailed(new Error('x'), {}, { dsn: DSN });
  assert(detailed.outcome === 'sent' && detailed.status === 200 && /^[0-9a-f]{32}$/.test(detailed.eventId) && await sendCrashReport(new Error('x'), {}, { dsn: DSN }) === 'sent' && await sendCrashReport(new Error('x'), {}, { dsn: '' }) === 'off', 'the detailed answer has the id and status, and the short answer is unchanged');

  console.log('\n[6] the screen');
  const page = read('src/features/admin/AdminPage.jsx');
  const card = page.slice(page.indexOf('function ErrorTestCard()'), page.indexOf('// Production-readiness probe.'));
  assert(/api\.post\('\/admin\/error-test', \{\}\)/.test(card) && /<ErrorTestCard\/>/.test(page.slice(page.indexOf('function ReadinessTab()'))), 'the readiness tab has the card and it calls the endpoint');
  assert(['sent', 'off', 'paused', 'refused', 'failed'].every((k) => new RegExp(`\\b${k}: '`).test(card)), 'every answer the endpoint can give has its own plain explanation');
  assert(!/[\u2013\u2014]/.test(card), 'no long dashes in the wording');
} finally {
  if (savedDsn === undefined) delete process.env.SENTRY_DSN; else process.env.SENTRY_DSN = savedDsn;
  if (savedEnv === undefined) delete process.env.SENTRY_ENVIRONMENT; else process.env.SENTRY_ENVIRONMENT = savedEnv;
  await sql`DELETE FROM rate_limits WHERE key LIKE 'admin:error-test:%'`.catch(() => {});
  await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
}

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
