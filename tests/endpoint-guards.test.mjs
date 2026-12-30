// Every server endpoint either checks who is asking, or is on the list below
// of endpoints that are open on purpose, with what protects each one.
//
// The point is the day someone adds a new endpoint and forgets the check:
// this test fails until they either add it or put the endpoint on the list
// and say why it is public. It also fails if a public endpoint loses the
// protection the list says it has (its rate limit, its signature check).
//
// This proves every endpoint HAS a check. It does not prove each check is
// the right one; the per-feature tests do that.
//
// Run: node ./tests/endpoint-guards.test.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };

// What counts as "checks who is asking": a signed-in person, an operator,
// the scheduled-job secret, or an active workspace (which needs a session).
const GUARD = /requireUser|requireSuperAdmin|cronAuthorized|requireClient|requireHelper|requireOwner|requireWorkspace|ensureActiveWorkspace|readSession|requireAdmin|requireMember|requirePortal/;

// What protects an endpoint that is open on purpose.
const PROTECTION = {
  limit: /enforce\(|rateLimit\(|memRateLimit\(/,
  signed: /signature|verifyWebhook|timingSafeEqual|secretsMatch|constructEvent|hmac|Bearer/i,
  token: /token/i,
  retired: /retired|gone\(/i,
  sameorigin: /requireSameOrigin/,
};

const PUBLIC = {
  // Webhooks: the sender proves itself with a signature or shared secret.
  'api/billing/revenuecat-webhook.js': ['signed'],
  'api/sms/inbound.js': ['signed', 'token'],
  'api/webhooks/billing.js': ['signed'],
  'api/webhooks/paypal/[workspaceId].js': ['signed'],
  'api/webhooks/paypal/index.js': ['signed', 'token'],
  'api/webhooks/square/[workspaceId].js': ['signed', 'token'],
  'api/webhooks/stripe-platform.js': ['signed'],
  'api/webhooks/stripe/[workspaceId].js': ['signed'],
  'api/webhooks/twilio/sms.js': ['signed', 'token'],
  // Health checks and public keys: nothing private in them.
  'api/health.js': [],
  'api/health/ready.js': ['token'],
  'api/push/vapid-public-key.js': [],
  // Retired features: answer "gone" to everyone.
  'api/campaigns/[id].js': ['retired'],
  'api/campaigns/[id]/send.js': ['retired'],
  // A business's public website, shop and address: public pages by design.
  'api/address/[name].js': [],
  'api/cancellation-policy/public.js': ['limit', 'token', 'sameorigin'],
  'api/programs/public/[id].js': ['limit'],
  'api/shop/[slug]/index.js': ['limit'],
  'api/shop/[slug]/pv.js': ['limit'],
  'api/shop/sitemap.xml.js': [],
  'api/site/[handle]/[slug].js': [],
  'api/site/[handle]/checkout.js': ['limit', 'signed', 'token'],
  'api/site/[handle]/index.js': [],
  'api/site/[handle]/products.js': ['limit'],
  'api/site/[handle]/pv.js': ['limit'],
  'api/site/[handle]/robots.txt.js': [],
  'api/site/[handle]/sitemap.xml.js': [],
  'api/website/by-host.js': [],
  'api/website/form-submission.js': ['limit'],
  // Signing in and signing up: used before there is a session.
  'api/auth/dev-login.js': ['limit', 'signed', 'token'],
  'api/auth/forgot-password.js': ['limit', 'signed', 'token', 'sameorigin'],
  'api/auth/logout.js': ['sameorigin'],
  // The emailed invite link is the proof; a session is only looked at to
  // tell "already signed in as this helper" from "someone else".
  'api/helper/accept.js': ['limit', 'token', 'sameorigin'],
  'api/auth/mfa/send-code.js': ['token', 'sameorigin'],
  'api/auth/signup-status.js': ['limit', 'sameorigin'],
  'api/early-access/invite.js': ['limit', 'token', 'sameorigin'],
  'api/early-access/status.js': ['token'],
  'api/early-access/verify.js': ['limit', 'signed', 'sameorigin'],
  'api/newsletter.js': ['limit'],
  'api/waitlist/join.js': ['limit', 'token', 'sameorigin'],
  'api/waitlist/verify.js': ['limit', 'sameorigin'],
  // Links sent to one person: the link carries a secret token, or the page is a checkout for a named business.
  'api/calendar/feed/[token].js': ['limit', 'token'],
  'api/calendar/invite.js': ['limit', 'signed'],
  'api/calendar/public/contact.js': ['limit', 'token'],
  'api/calendar/public/rebook.js': ['limit', 'token'],
  'api/calendar/public/waitlist-offer.js': ['limit', 'token', 'sameorigin'],
  'api/documents/file.js': ['limit', 'token'],
  'api/exit-interview.js': ['limit', 'token', 'sameorigin'],
  'api/finance/paypal-return.js': ['token'],
  'api/gift-cards/check.js': ['limit'],
  'api/gift-cards/checkout.js': ['limit', 'signed', 'token'],
  'api/invoice-pay/[token].js': ['limit', 'token'],
  'api/invoice-pay/claim.js': ['limit', 'token'],
  'api/invoice-pay/gift-card.js': ['limit', 'token'],
  'api/invoice-view/[token].js': ['limit', 'token'],
  'api/membership-change/[token].js': ['limit', 'token'],
  'api/memberships/checkout.js': ['limit', 'token'],
  'api/packages/checkout.js': ['limit', 'token'],
  'api/programs/checkout.js': ['limit', 'token'],
  'api/programs/coupon-check.js': ['limit'],
  'api/programs/media.js': ['limit', 'token'],
  'api/quote-view/[token].js': ['limit', 'token'],
  'api/review/[token].js': ['limit', 'token'],
  'api/unsubscribe.js': ['signed', 'token'],
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== '_lib') walk(full, out); } else if (name.endsWith('.js')) out.push(path.relative(ROOT, full).split(path.sep).join('/'));
  }
  return out;
}

const endpoints = walk(path.join(ROOT, 'api')).sort();
const src = Object.fromEntries(endpoints.map((f) => [f, readFileSync(path.join(ROOT, f), 'utf8')]));
const guarded = endpoints.filter((f) => GUARD.test(src[f]));
const open = endpoints.filter((f) => !GUARD.test(src[f]));

console.log('\n[1] every endpoint is accounted for');
assert(endpoints.length > 400, `${endpoints.length} endpoints found`);
const unlisted = open.filter((f) => !(f in PUBLIC));
assert(unlisted.length === 0, unlisted.length
  ? `these endpoints check nobody and are not on the public list. Add the sign-in check, or list them in tests/endpoint-guards.test.mjs with what protects them: ${unlisted.join(', ')}`
  : `${guarded.length} check who is asking; the other ${open.length} are all on the public list`);
const stale = Object.keys(PUBLIC).filter((f) => !(f in src));
assert(stale.length === 0, `nothing on the public list has been deleted or renamed (${stale.join(', ') || 'none'})`);
const both = Object.keys(PUBLIC).filter((f) => f in src && GUARD.test(src[f]));
assert(both.length === 0, `nothing on the public list has since gained a sign-in check and should come off it (${both.join(', ') || 'none'})`);

console.log('\n[2] each public endpoint still has the protection it is listed with');
const lost = [];
for (const [f, kinds] of Object.entries(PUBLIC)) {
  if (!(f in src)) continue;
  for (const k of kinds) if (!PROTECTION[k].test(src[f])) lost.push(`${f} (${k})`);
}
assert(lost.length === 0, `none has lost one (${lost.join(', ') || 'none'})`);
const kindsOk = Object.values(PUBLIC).every((kinds) => Array.isArray(kinds) && kinds.every((k) => k in PROTECTION));
assert(kindsOk, 'every protection named on the list is one this test knows how to check');
// Anything that changes data from outside must be limited, signed or carry a token.
const writes = Object.keys(PUBLIC).filter((f) => f in src && /req\.method\s*[!=]==?\s*'(POST|PUT|PATCH|DELETE)'|methodNotAllowed\(res, \[[^\]]*'(POST|PUT|PATCH|DELETE)'/.test(src[f]));
const bare = writes.filter((f) => !PUBLIC[f].some((k) => ['limit', 'signed', 'token', 'retired', 'sameorigin'].includes(k)));
assert(bare.length === 0, `every public endpoint that accepts changes is rate-limited, signed, token-bound or same-site only (${bare.join(', ') || 'none bare'}; ${writes.length} accept changes)`);
const webhooks = Object.keys(PUBLIC).filter((f) => f.includes('/webhooks/') || f.endsWith('revenuecat-webhook.js'));
assert(webhooks.length >= 7 && webhooks.every((f) => PUBLIC[f].includes('signed')), `every webhook checks a signature or shared secret (${webhooks.length})`);

console.log('\n[3] scheduled jobs and the operator console');
const crons = endpoints.filter((f) => f.startsWith('api/cron/'));
const openCrons = crons.filter((f) => !/cronAuthorized/.test(src[f]));
assert(crons.length > 30 && openCrons.length === 0, `all ${crons.length} scheduled jobs require the job secret (${openCrons.join(', ') || 'none open'})`);
const admin = endpoints.filter((f) => f.startsWith('api/admin/'));
// One exception, on purpose: "stop viewing as this person" runs while the
// operator is signed in AS that person, so it cannot ask for an operator
// session. It proves itself another way: the operator's own signed session,
// kept aside when the viewing started, must match.
const STOP_VIEWING_AS = 'api/admin/impersonate/stop.js';
const openAdmin = admin.filter((f) => f !== STOP_VIEWING_AS && !/requireSuperAdmin|isSuperAdminBySession|x-admin-secret|ADMIN_SECRET/.test(src[f]));
assert(admin.length > 25 && openAdmin.length === 0, `all ${admin.length} operator endpoints require the operator (${openAdmin.join(', ') || 'none open'})`);
const stop = src[STOP_VIEWING_AS] || '';
assert(/readImpersonationBackup\(req\)/.test(stop) && /jwt\.verify\(backup, process\.env\.JWT_SECRET, \{ algorithms: \['HS256'\] \}\)/.test(stop) && /if \(backupClaims\.sub !== actorUserId\)/.test(stop) && /requireSameOrigin/.test(stop),
  'the one exception ("stop viewing as") only hands back the operator\'s own signed session, and only to the operator who started it');

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
