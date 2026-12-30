// A stranger cannot raise the operator's alarms (security list item 5).
//   [1] a cron address opened without the secret leaves no "failed run"
//   [2] a run that is allowed is recorded, and so is one that throws
//   [3] webhook posts with no signature leave no row and raise no alert
//   [4] a delivery signed the provider's way that fails the check still counts
//   [5] what counts as "signed", provider by provider; every call site passes the request
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-cron-webhook-noise.test.mjs
process.env.CRON_SECRET = 'cron-test-secret-at-least-32-chars-long-ok';
process.env.ADMIN_SECRET = 'test-admin-secret-at-least-32-chars-long-please';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_platform_secret_for_noise_test';
process.env.REVENUECAT_WEBHOOK_SECRET = 'rc-test-webhook-secret-123456';
process.env.IVY_TWILIO_AUTH_TOKEN = 'twilio-test-auth-token';
delete process.env.PAYPAL_WEBHOOK_ID;

import fs from 'node:fs';
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { trackCron } from '../api/_lib/cronMetrics.js';
import { cronAuthorized } from '../api/_lib/cronAuth.js';
import { unauthorized } from '../api/_lib/json.js';
import * as webhookFailures from '../api/_lib/webhookFailures.js';
const { recordWebhookFailure, SIGNATURE_FAILURE } = webhookFailures;
// Not there before the fix: every "is it signed" question then answers no.
const carriesProviderSignature = (source, req) => webhookFailures.carriesProviderSignature?.(source, req);
import { checkWebhookFailures, checkCronHealth } from '../api/cron/ops-alerts.js';
import docReminders from '../api/cron/doc-reminders.js';
import stripePlatform from '../api/webhooks/stripe-platform.js';
import revenuecat from '../api/billing/revenuecat-webhook.js';
import twilioSms from '../api/webhooks/twilio/sms.js';
import paypalIndex from '../api/webhooks/paypal/index.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const HOST = 'www.joinivy.ai';
const mkRes = () => ({ statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } });
async function call(handler, { method = 'GET', url = '/api/x', headers = {}, body } = {}) {
  const req = { method, url, query: {}, headers: { host: HOST, ...headers } };
  if (body !== undefined) req.body = body;
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}
const BEARER = { authorization: `Bearer ${process.env.CRON_SECRET}` };
const runsOf = async (name) => (await sql`SELECT ok, finished_at, error_message FROM cron_runs WHERE name = ${name} ORDER BY id`).rows;
const failuresOf = async (source) => (await sql`SELECT event_type, message FROM webhook_failures WHERE source = ${source} ORDER BY id`).rows;
const stripeSig = (payload, secret, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}`;

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM webhook_failures`;

  console.log('\n[1] a cron address opened by a stranger');
  await sql`DELETE FROM cron_runs WHERE name = 'doc-reminders'`;
  const codes = [];
  for (const method of ['GET', 'POST', 'GET']) codes.push((await call(docReminders, { method, url: '/api/cron/doc-reminders' })).statusCode);
  codes.push((await call(docReminders, { url: '/api/cron/doc-reminders', headers: { authorization: 'Bearer wrong-secret' } })).statusCode);
  assert(codes.every((c) => c === 401), `is refused every time (${codes.join(', ')})`);
  let rows = await runsOf('doc-reminders');
  assert(rows.length === 0, `and leaves no run behind (${rows.length} rows, ${rows.filter((r) => r.ok === false).length} marked failed)`);
  const alert = (await checkCronHealth()).find((a) => a.key === 'cron:doc-reminders' && /failed/.test(a.title));
  assert(!alert, 'so the operator is not told the job failed');

  console.log('\n[2] real runs are still recorded');
  const ok = await call(docReminders, { url: '/api/cron/doc-reminders', headers: BEARER });
  rows = await runsOf('doc-reminders');
  assert(ok.statusCode === 200 && rows.length === 1 && rows[0].ok === true && rows[0].finished_at, 'a run with the secret is recorded as a success');
  const probe = `sec-probe-${Date.now()}`;
  const throws = trackCron(probe, async (req, res) => {
    if (!(await cronAuthorized(req))) return unauthorized(res);
    throw new Error('the job itself broke');
  });
  let thrown = null;
  try { await call(throws, { headers: BEARER }); } catch (e) { thrown = e; }
  rows = await runsOf(probe);
  assert(thrown?.message === 'the job itself broke' && rows.length === 1 && rows[0].ok === false && /the job itself broke/.test(rows[0].error_message || ''),
    'a job that throws for an allowed caller is recorded as failed, with its error');
  await call(throws, {});
  assert((await runsOf(probe)).length === 1, 'the same job opened by a stranger adds nothing');
  await sql`DELETE FROM cron_runs WHERE name = ${probe}`;

  console.log('\n[3] webhook posts with no signature');
  const evt = JSON.stringify({ id: 'evt_noise', type: 'payment_intent.succeeded', data: { object: {} } });
  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await call(stripePlatform, { method: 'POST', url: '/api/webhooks/stripe-platform', body: evt })).statusCode);
  statuses.push((await call(stripePlatform, { method: 'POST', url: '/api/webhooks/stripe-platform', body: evt, headers: { 'stripe-signature': 'not a signature' } })).statusCode);
  assert(statuses.every((c) => c === 400), `Stripe: refused as before (${[...new Set(statuses)].join(', ')})`);
  assert((await failuresOf('stripe-platform')).length === 0, 'Stripe: seven unsigned posts leave no row');
  for (let i = 0; i < 6; i++) await call(revenuecat, { method: 'POST', url: '/api/billing/revenuecat-webhook', body: '{}' });
  assert((await failuresOf('revenuecat')).length === 0, 'RevenueCat: posts with no Authorization leave no row');
  for (let i = 0; i < 6; i++) await call(twilioSms, { method: 'POST', url: '/api/webhooks/twilio/sms', body: 'From=%2B15550001111&Body=hi' });
  assert((await failuresOf('twilio')).length === 0, 'Twilio: posts with no signature leave no row');
  for (let i = 0; i < 6; i++) await call(paypalIndex, { method: 'POST', url: '/api/webhooks/paypal', body: '{"id":"WH-1"}' });
  assert((await failuresOf('paypal')).length === 0, 'PayPal: posts with no transmission headers leave no row');
  const quiet = await checkWebhookFailures();
  assert(quiet.length === 0, `no alert is raised (${quiet.map((a) => a.key).join(', ') || 'none'})`);

  console.log('\n[4] a signed delivery that fails the check');
  for (let i = 0; i < 5; i++) {
    const r = await call(stripePlatform, { method: 'POST', url: '/api/webhooks/stripe-platform', body: evt, headers: { 'stripe-signature': stripeSig(evt, 'whsec_the_secret_before_it_was_rotated') } });
    if (r.statusCode !== 400) statuses.push(`unexpected ${r.statusCode}`);
  }
  const stored = await failuresOf('stripe-platform');
  assert(stored.length === 5 && stored.every((r) => r.event_type === SIGNATURE_FAILURE), `Stripe: five deliveries signed with the wrong secret are recorded (${stored.length})`);
  const loud = await checkWebhookFailures();
  assert(loud.some((a) => a.key === 'webhook_signature' && a.severity === 'critical'), 'and raise the signature alert, as a rotated secret should');
  await call(revenuecat, { method: 'POST', url: '/api/billing/revenuecat-webhook', body: '{}', headers: { authorization: 'Bearer the-old-secret' } });
  assert((await failuresOf('revenuecat')).length === 1, 'RevenueCat: a wrong bearer is recorded');
  const twSig = crypto.createHmac('sha1', 'the-old-token').update('x').digest('base64');
  await call(twilioSms, { method: 'POST', url: '/api/webhooks/twilio/sms', body: 'From=%2B15550001111&Body=hi', headers: { 'x-twilio-signature': twSig } });
  assert((await failuresOf('twilio')).length === 1, 'Twilio: a wrong signature is recorded');
  const ppHeaders = { 'paypal-transmission-id': 'abc', 'paypal-transmission-sig': 'c2ln', 'paypal-transmission-time': new Date().toISOString(), 'paypal-cert-url': 'https://api.paypal.com/cert', 'paypal-auth-algo': 'SHA256withRSA' };
  await call(paypalIndex, { method: 'POST', url: '/api/webhooks/paypal', body: '{"id":"WH-1"}', headers: ppHeaders });
  const pp = await failuresOf('paypal');
  assert(pp.length === 1 && pp[0].event_type === 'verification_error', 'PayPal: a delivery with its headers that cannot be verified is recorded');
  await sql`DELETE FROM webhook_failures`;
  await recordWebhookFailure({ source: 'stripe', eventType: 'invoice.paid', message: 'handler threw' });
  await recordWebhookFailure({ source: 'stripe', eventType: SIGNATURE_FAILURE, message: 'seeded by a script' });
  assert((await failuresOf('stripe')).length === 2, 'a failure after verification (no request passed) is recorded as before');

  console.log('\n[5] what counts as signed');
  const h = (headers) => ({ headers });
  const hex = 'a'.repeat(64);
  assert(carriesProviderSignature('stripe', h({ 'stripe-signature': `t=1767052800,v1=${hex}` })) && carriesProviderSignature('billing', h({ 'stripe-signature': `v1=${hex},v0=${hex}, t=1767052800` })),
    'Stripe: t= and v1= in either order');
  assert(!carriesProviderSignature('stripe', h({})) && !carriesProviderSignature('stripe-platform', h({ 'stripe-signature': 't=1767052800' })) && !carriesProviderSignature('stripe', h({ 'stripe-signature': `t=now,v1=${hex}` })) && !carriesProviderSignature('stripe', h({ 'stripe-signature': 't=1767052800,v1=short' })),
    'Stripe: a missing header, a missing part or a part of the wrong form is not');
  assert(carriesProviderSignature('square', h({ 'x-square-hmacsha256-signature': crypto.createHmac('sha256', 'k').update('x').digest('base64') })) && !carriesProviderSignature('square', h({ 'x-square-hmacsha256-signature': 'abc' })) && !carriesProviderSignature('square', h({})),
    'Square: a base64 HMAC-SHA256 is, anything else is not');
  assert(carriesProviderSignature('twilio', h({ 'x-twilio-signature': twSig })) && !carriesProviderSignature('twilio', h({ 'x-twilio-signature': 'x' })), 'Twilio: a base64 HMAC-SHA1 is');
  assert(carriesProviderSignature('paypal', h(ppHeaders)) && !carriesProviderSignature('paypal', h({ ...ppHeaders, 'paypal-transmission-sig': '' })), 'PayPal: all five transmission headers');
  assert(carriesProviderSignature('revenuecat', h({ authorization: 'Bearer x' })) && !carriesProviderSignature('revenuecat', h({})), 'RevenueCat: an Authorization header');
  const files = ['api/billing/revenuecat-webhook.js', 'api/webhooks/billing.js', 'api/webhooks/stripe-platform.js', 'api/webhooks/stripe/[workspaceId].js',
    'api/webhooks/square/[workspaceId].js', 'api/webhooks/twilio/sms.js', 'api/webhooks/paypal/index.js', 'api/webhooks/paypal/[workspaceId].js'];
  const missing = [];
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split('\n').filter((l) => /recordWebhookFailure\(/.test(l) && /SIGNATURE_FAILURE|verification_error/.test(l));
    if (lines.length === 0 || !lines.every((l) => /,\s*req\s*\}\)/.test(l))) missing.push(f);
  }
  assert(missing.length === 0, `every handler passes the request when the delivery is not verified yet (${missing.join(', ') || 'all 8'})`);
  const all = fs.readdirSync('api', { recursive: true }).filter((f) => String(f).endsWith('.js')).map((f) => `api/${f}`);
  const others = all.filter((f) => !files.includes(f) && f !== 'api/_lib/webhookFailures.js' && /recordWebhookFailure\([^)]*(SIGNATURE_FAILURE|verification_error)/.test(fs.readFileSync(f, 'utf8')));
  assert(others.length === 0, `and there is no other place that records an unverified delivery (${others.join(', ') || 'none'})`);
  await sql`DELETE FROM webhook_failures`;
  await sql`DELETE FROM cron_runs WHERE name = 'doc-reminders'`;
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(() => {
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
