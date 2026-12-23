// Every server endpoint has a limit on how often it can be called, or is on
// the short list below of endpoints that must not have one, with the reason.
//
// The point is the day someone adds an endpoint and forgets: this test
// fails until the endpoint either passes the sign-in gate (which counts
// changes per account and watches reads), calls a limiter itself, or is
// listed here with why a limit would do harm.
//
//   [1] every endpoint is accounted for
//   [2] the sign-in gate really does the counting, and the operator and
//       helper gates go through it
//   [3] each endpoint with no limit still has the protection its reason names
//   [4] the per-visitor limit on small public routes: 300 a minute per
//       network address and route, then 429; other visitors and other
//       routes are untouched; the refusal is never cached
//   [5] the routes that cost money per call each have their own allowance
//
// Run: node --import ./tests/bootstrap.mjs ./tests/rate-limit-coverage.test.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { publicReadsExceeded, PUBLIC_READS_PER_MINUTE } from '../api/_lib/publicPace.js';
import vapidKey from '../api/push/vapid-public-key.js';
import siteRobots from '../api/site/[handle]/robots.txt.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

// Passes the sign-in gate: requireUser counts every change per account
// (api/_lib/requestPace.js) and watches reads (api/_lib/activityWatch.js).
const COUNTED = /requireUser\(|requireSuperAdmin\(|requireHelper\(/;
// Calls a limiter itself.
const LIMITED = /enforce\(|rateLimit\(|memRateLimit\(|reserveAttempt\(|countRecent\(|claimCooldown\(|publicReadsExceeded\(|uploadsLimited\(|guardVisit\(/;

// Endpoints with no limit, on purpose. `needs` is what must still be in the
// file for the reason to hold.
const SIGNED = /signature|verifyWebhook|timingSafeEqual|secretsMatch|constructEvent|hmac|Bearer/i;
const NO_LIMIT = {
  // The sender proves itself with a signature or shared secret, and a
  // refused delivery is a payment or a message that never arrives.
  'api/billing/revenuecat-webhook.js': { why: 'signed webhook', needs: SIGNED },
  'api/sms/inbound.js': { why: 'signed webhook', needs: SIGNED },
  'api/webhooks/billing.js': { why: 'signed webhook', needs: SIGNED },
  'api/webhooks/paypal/[workspaceId].js': { why: 'signed webhook', needs: SIGNED },
  'api/webhooks/paypal/index.js': { why: 'signed webhook', needs: SIGNED },
  'api/webhooks/square/[workspaceId].js': { why: 'signed webhook', needs: SIGNED },
  'api/webhooks/stripe-platform.js': { why: 'signed webhook', needs: SIGNED },
  'api/webhooks/stripe/[workspaceId].js': { why: 'signed webhook', needs: SIGNED },
  'api/webhooks/twilio/sms.js': { why: 'signed webhook', needs: SIGNED },
  // A payer coming back from PayPal, or an owner coming back from Square:
  // refusing here leaves an approved payment uncaptured or a connection
  // half made. Both carry a value only the provider or Ivy could have issued.
  'api/finance/paypal-return.js': { why: 'return from PayPal with its order token', needs: /token/i },
  'api/finance/square-oauth-callback.js': { why: 'return from Square with a state Ivy signed', needs: /jwt\.verify/ },
  // Must always work.
  'api/auth/logout.js': { why: 'signing out must never be refused', needs: /clearSessionCookie|requireSameOrigin/ },
  'api/admin/impersonate/stop.js': { why: 'an operator leaving "view as" must never be refused', needs: /readImpersonationBackup|restoreFromImpersonation/ },
  'api/unsubscribe.js': { why: 'mail services press Unsubscribe for many people from the same addresses; the link is signed', needs: /verify|signature|token/i },
  'api/health.js': { why: 'read by uptime monitors', needs: /./ },
  'api/health/ready.js': { why: 'read by uptime monitors; details need a token', needs: /token/i },
  // Limited inside the helper it calls: one code per 30 seconds, 5 an hour
  // per account, 20 an hour per network address (checked in [3]).
  'api/auth/mfa/send-code.js': { why: 'limited in api/_lib/mfaEmail.js', needs: /sendLoginCode|mfaEmail/ },
  // Sends the app's own page for any address it does not know. Name
  // look-ups, the part worth limiting, are counted in the file.
  'api/address/[name].js': { why: 'the app page for an unknown address', needs: /resolveIvyAddress/ },
  // Retired: answer "gone" to everyone.
  'api/campaigns/[id].js': { why: 'retired', needs: /retired|gone\(/i },
  'api/campaigns/[id]/send.js': { why: 'retired', needs: /retired|gone\(/i },
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== '_lib') walk(full, out); } else if (name.endsWith('.js')) out.push(path.relative(ROOT, full).split(path.sep).join('/'));
  }
  return out;
}
function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { if (s !== undefined) { try { this.body = JSON.parse(s); } catch { this.body = s; } } return this; } };
}
// A raw Node-style response: no status() or json().
function rawRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    end(s) { if (s !== undefined) { try { this.body = JSON.parse(s); } catch { this.body = s; } } return this; } };
}
const from = (ip, extra = {}) => ({ method: 'GET', url: '/x', query: {}, headers: { 'x-real-ip': ip, host: 'localhost:3000' }, ...extra });

async function run() {
  const endpoints = walk(path.join(ROOT, 'api')).sort();
  const src = Object.fromEntries(endpoints.map((f) => [f, read(f)]));

  console.log('\n[1] every endpoint is accounted for');
  assert(endpoints.length > 400, `${endpoints.length} endpoints found`);
  const crons = endpoints.filter((f) => f.startsWith('api/cron/'));
  const counted = endpoints.filter((f) => COUNTED.test(src[f]));
  const limited = endpoints.filter((f) => !COUNTED.test(src[f]) && LIMITED.test(src[f]));
  const jobs = crons.filter((f) => !COUNTED.test(src[f]) && !LIMITED.test(src[f]));
  const bare = endpoints.filter((f) => !COUNTED.test(src[f]) && !LIMITED.test(src[f]) && !f.startsWith('api/cron/'));
  const unlisted = bare.filter((f) => !(f in NO_LIMIT));
  assert(unlisted.length === 0, unlisted.length
    ? `these endpoints have no limit and are not on the list. Add the sign-in gate or a limiter, or list them in tests/rate-limit-coverage.test.mjs with the reason: ${unlisted.join(', ')}`
    : `${counted.length} pass the sign-in gate, ${limited.length} call a limiter, ${jobs.length} are scheduled jobs, ${bare.length} are on the no-limit list`);
  const stale = Object.keys(NO_LIMIT).filter((f) => !(f in src));
  assert(stale.length === 0, `nothing on the no-limit list has been deleted or renamed (${stale.join(', ') || 'none'})`);
  const gated = Object.keys(NO_LIMIT).filter((f) => f in src && COUNTED.test(src[f]));
  assert(gated.length === 0, `nothing on the no-limit list has since gained the sign-in gate and should come off it (${gated.join(', ') || 'none'})`);
  assert(Object.keys(NO_LIMIT).length <= 21, `the no-limit list has not grown (${Object.keys(NO_LIMIT).length})`);
  const openJobs = crons.filter((f) => !/cronAuthorized/.test(src[f]));
  assert(crons.length > 30 && openJobs.length === 0, `all ${crons.length} scheduled jobs need the job secret, so nobody outside can call them at all (${openJobs.join(', ') || 'none open'})`);
  const publicLimited = ['api/push/vapid-public-key.js', 'api/shop/sitemap.xml.js', 'api/site/[handle]/sitemap.xml.js', 'api/site/[handle]/robots.txt.js', 'api/website/by-host.js', 'api/early-access/status.js'];
  assert(publicLimited.every((f) => /publicReadsExceeded\(req, res, '/.test(src[f])), 'the six small public routes that had no limit now have the per-visitor one');

  console.log('\n[2] the sign-in gate does the counting');
  const auth = read('api/_lib/auth.js');
  const gate = auth.slice(auth.indexOf('export async function requireUser'), auth.indexOf('export class HelperOnlyError'));
  assert(/await paceWrites\(req, res, row/.test(gate), 'requireUser counts changes per account');
  assert(/watchRead\(req, row/.test(gate), 'and watches reads');
  assert(/await requireUser\(req, res\)/.test(read('api/_lib/admin.js')) && /await requireUser\(req, res\)/.test(read('api/_lib/helpers.js')), 'the operator gate and the helper gate both go through it');

  console.log('\n[3] endpoints with no limit keep the protection their reason names');
  const lost = Object.entries(NO_LIMIT).filter(([f, v]) => f in src && !v.needs.test(src[f])).map(([f, v]) => `${f} (${v.why})`);
  assert(lost.length === 0, `none has lost it (${lost.join(', ') || 'none'})`);
  assert(Object.values(NO_LIMIT).every((v) => typeof v.why === 'string' && v.why.length > 5), 'each has a reason written down');
  const mfa = read('api/_lib/mfaEmail.js');
  assert(/MFA_EMAIL_MAX_PER_HOUR = 5\b/.test(mfa) && /MFA_EMAIL_COOLDOWN_SECONDS = 30\b/.test(mfa) && /MFA_EMAIL_IP_MAX_PER_HOUR = 20\b/.test(mfa), 'emailed sign-in codes: one per 30 seconds, 5 an hour per account, 20 an hour per network address');

  console.log('\n[4] the per-visitor limit on small public routes');
  assert(PUBLIC_READS_PER_MINUTE === 300, `300 a minute (${PUBLIC_READS_PER_MINUTE})`);
  process.env.VAPID_PUBLIC_KEY ||= 'BPtestkeytestkeytestkeytestkeytestkeytestkeytestkeytestkeytestkeytestkeytestkeytestkey0';
  const codes = [];
  for (let i = 0; i < 300; i++) { const r = mockRes(); await vapidKey(from('192.0.2.10'), r); codes.push(r.statusCode); }   // eslint-disable-line no-await-in-loop
  assert(codes.every((c) => c !== 429), `300 requests in a minute from one address are answered (${[...new Set(codes)].join(',')})`);
  let r = mockRes(); await vapidKey(from('192.0.2.10'), r);
  assert(r.statusCode === 429 && typeof r.body?.error === 'string' && !/[—–]/.test(r.body.error), `the 301st is refused (${r.statusCode} "${r.body?.error}")`);
  assert(r.headers['retry-after'] === '60' && r.headers['cache-control'] === 'no-store', 'with a time to try again, and marked never to be cached');
  r = mockRes(); await vapidKey(from('192.0.2.11'), r);
  assert(r.statusCode !== 429, `another visitor is untouched (${r.statusCode})`);
  r = rawRes(); await siteRobots(from('192.0.2.10', { query: { handle: 'nobody-here' } }), r);
  assert(r.statusCode === 200, `the same visitor on another route is untouched (${r.statusCode})`);
  // A route that answers with a plain Node response.
  for (let i = 0; i < 300; i++) publicReadsExceeded(from('192.0.2.12'), rawRes(), 'site-robots');
  r = rawRes(); await siteRobots(from('192.0.2.12', { query: { handle: 'nobody-here' } }), r);
  assert(r.statusCode === 429 && r.body?.error && r.headers['cache-control'] === 'no-store', `a plain-text route refuses the same way (${r.statusCode})`);
  assert(publicReadsExceeded(from('192.0.2.13'), mockRes(), 'x', 2) === false && publicReadsExceeded(from('192.0.2.13'), mockRes(), 'x', 2) === false && publicReadsExceeded(from('192.0.2.13'), mockRes(), 'x', 2) === true, 'the count is exact: two allowed means the third is refused');
  // A made-up forwarding header does not give a fresh allowance.
  const spoof = (n) => ({ method: 'GET', url: '/x', query: {}, headers: { 'x-real-ip': '192.0.2.14', 'x-forwarded-for': `10.9.${n}.1, 192.0.2.14`, host: 'localhost:3000' } });
  let spoofed = 0;
  for (let i = 0; i < 4; i++) if (!publicReadsExceeded(spoof(i), mockRes(), 'y', 3)) spoofed++;
  assert(spoofed === 3, `changing a header the visitor controls does not reset the count (${spoofed} of 4 allowed)`);

  console.log('\n[5] the routes that cost money per call');
  const ivy = read('api/_lib/ivy.js');
  assert(/enforce\(/.test(src['api/ivy/index.js']) && /enforce\(/.test(src['api/ivy/stream.js']), 'both assistant chat routes have a limit per account');
  assert(/DAILY_TOKEN_CAP\s*=/.test(ivy) && /daily-token-cap/.test(ivy), 'and the assistant has a daily allowance per business behind them');
  const callers = endpoints.filter((f) => /generateReply\(/.test(src[f]));
  assert(callers.length === 2 && callers.every((f) => f.startsWith('api/ivy/')), `no other route can reach the model on a visitor's or owner's say-so (${callers.join(', ')})`);
  const usage = read('api/_lib/usageCounters.js');
  assert(/DEFAULT_EMAIL_CAP_PER_DAY\s*=\s*1000\b/.test(usage) && /DEFAULT_SMS_CAP_PER_DAY\s*=\s*200\b/.test(usage), 'email (1,000 a day) and texts (200 a day) have an allowance per business');
  assert(/tryConsumeQuota\(workspaceId, 'email'/.test(read('api/_lib/email.js')) && /tryConsumeQuota\(workspaceId, 'sms'/.test(read('api/_lib/sms.js')), "taken inside the helpers that send a business's mail and texts");
  const uploads = endpoints.filter((f) => /handleUpload\(/.test(src[f]));
  const uncounted = uploads.filter((f) => !/uploadsLimited\(|enforce\(/.test(src[f]));
  assert(uploads.length >= 9 && uncounted.length === 0, `all ${uploads.length} upload routes count uploads per account (${uncounted.join(', ') || 'none uncounted'})`);

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
