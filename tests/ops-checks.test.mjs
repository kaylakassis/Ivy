// The two checks that run outside the test suite:
//   [1] the live-site check that runs after every deploy
//   [2] the weekly audit of the packages the live site uses
//   [3] both are wired into the pipeline
//
// Run: node ./tests/ops-checks.test.mjs
import { readFileSync } from 'node:fs';
import { checkSite, CHECKS, mainScriptOf, DEFAULT_SITE } from '../scripts/check-live-site.mjs';
import { judge, ACCEPTED } from '../scripts/audit-production.mjs';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// ── A stand-in for the live site ──
const HOME = '<!doctype html><html><head><title>Ivy</title><script type="module" crossorigin src="/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>';
const SECURE = { 'strict-transport-security': 'max-age=63072000', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'" };
function healthySite() {
  return {
    '/api/health': { status: 200, type: 'application/json', body: JSON.stringify({ status: 'ok', db: 'ok' }) },
    '/': { status: 200, type: 'text/html; charset=utf-8', body: HOME, headers: SECURE },
    '/assets/index-abc123.js': { status: 200, type: 'text/javascript', body: 'x'.repeat(20000) },
    '/pricing': { status: 200, type: 'text/html', body: '<html>Ivy pricing</html>' },
    '/features': { status: 200, type: 'text/html', body: '<html>Ivy features</html>' },
    '/terms': { status: 200, type: 'text/html', body: '<html>Ivy Terms of Service</html>' },
    '/privacy': { status: 200, type: 'text/html', body: '<html>Ivy Privacy Policy</html>' },
    '/api/early-access/status': { status: 200, type: 'application/json', body: JSON.stringify({ formToken: `${Date.now()}.${'a'.repeat(32)}` }) },
    '/api/auth/me': { status: 401, type: 'application/json', body: '{"error":"Unauthorized"}' },
    '/api/admin/new-signups': { status: 401, type: 'application/json', body: '{}' },
    '/api/cron/db-prune': { status: 401, type: 'application/json', body: '{}' },
    '/robots.txt': { status: 200, type: 'text/plain', body: 'User-agent: *\nAllow: /\nSitemap: https://www.joinivy.ai/sitemap.xml' },
    '/sitemap.xml': { status: 200, type: 'application/xml', body: '<urlset></urlset>' },
  };
}
function fakeFetch(site, { calls = [], flaky = {} } = {}) {
  return async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (flaky[path] > 0) { flaky[path]--; throw new Error('connection reset'); }
    const hit = site[path] || { status: 404, type: 'text/plain', body: 'not found' };
    if (hit.hang) return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 5));
    return new Response(hit.body, { status: hit.status, headers: { 'content-type': hit.type, ...(hit.headers || {}) } });
  };
}
const quick = { attempts: 2, waitMs: 0, timeoutMs: 1000, sleep: async () => {} };
const run = (site, extra = {}) => checkSite('https://www.joinivy.ai', { fetchImpl: fakeFetch(site, extra), ...quick, ...extra.opts });
const failed = (out) => out.results.filter((r) => !r.passed).map((r) => r.name);
const breakIt = async (change) => { const site = healthySite(); change(site); return run(site); };

console.log('\n[1] the live-site check');
let out = await run(healthySite());
assert(out.ok && out.results.length === CHECKS.length && CHECKS.length >= 14, `a healthy site passes all ${CHECKS.length} checks`);
out = await breakIt((s) => { s['/api/health'] = { status: 503, type: 'application/json', body: JSON.stringify({ status: 'degraded', db: 'down' }) }; });
assert(!out.ok && failed(out).join() === 'The server and the database answer', 'a database that is down is caught');
out = await breakIt((s) => { s['/'].body = '<html><body>Application error</body></html>'; });
assert(!out.ok && failed(out).includes('The home page loads') && failed(out).includes('The app itself (its main script) loads'), 'a home page that is not the app is caught');
out = await breakIt((s) => { s['/assets/index-abc123.js'] = { status: 404, type: 'text/html', body: 'not found' }; });
assert(!out.ok && failed(out).join() === 'The app itself (its main script) loads', 'a page whose main script is missing is caught (a blank screen for everyone)');
out = await breakIt((s) => { s['/'].headers = { 'x-content-type-options': 'nosniff' }; });
assert(!out.ok && failed(out).join() === 'The home page is sent with its security headers', 'missing security headers are caught');
out = await breakIt((s) => { s['/api/early-access/status'] = { status: 500, type: 'application/json', body: '{"error":"x"}' }; });
assert(!out.ok && failed(out).join() === 'The sign-up form can start (it gets its one-time token)', 'a sign-up form that cannot start is caught');
out = await breakIt((s) => { s['/api/auth/me'] = { status: 200, type: 'application/json', body: '{"user":{}}' }; });
assert(!out.ok && failed(out).join() === 'Someone who is not signed in is told so, not let in', 'a visitor being treated as signed in is caught');
out = await breakIt((s) => { s['/api/admin/new-signups'] = { status: 200, type: 'application/json', body: '{"signups":[]}' }; s['/api/cron/db-prune'] = { status: 200, type: 'application/json', body: '{}' }; });
assert(!out.ok && failed(out).length === 2 && failed(out).includes('The operator console is closed to visitors') && failed(out).includes('Scheduled jobs cannot be started by visitors'), 'the operator console or a scheduled job left open to visitors is caught');
out = await breakIt((s) => { s['/terms'].body = '<html>Ivy</html>'; delete s['/sitemap.xml']; });
assert(!out.ok && failed(out).includes('Terms of Service page') && failed(out).includes('Sitemap'), 'a legal page without its text, or a missing sitemap, is caught');
// A deploy that takes a moment to settle is not called broken.
const calls = [];
out = await checkSite('https://www.joinivy.ai', { fetchImpl: fakeFetch(healthySite(), { calls, flaky: { '/api/health': 2 } }), ...quick, attempts: 5 });
assert(out.ok && out.results[0].attempts === 3, 'a check that fails twice and then passes counts as passed (a fresh deploy can take a moment)');
out = await breakIt((s) => { s['/pricing'] = { hang: true }; });
assert(!out.ok && out.results.find((r) => r.path === '/pricing').detail === 'no answer in time', 'a page that never answers is reported as that, and the rest still run');
assert(calls.every((p) => !/signin|login|password|token=/.test(p)) && CHECKS.every((c) => !c.method && !c.body), 'it only reads public addresses: it signs in to nothing and sends nothing');
assert(mainScriptOf(HOME) === '/assets/index-abc123.js' && mainScriptOf('<html></html>') === null && DEFAULT_SITE === 'https://www.joinivy.ai', 'it finds the app\'s main script from the page that loads it');

console.log('\n[2] the weekly package audit');
const via = (id, severity, title = 'x') => ({ url: `https://github.com/advisories/${id}`, severity, title });
const known = Object.keys(ACCEPTED);
let j = judge({ vulnerabilities: { 'react-router': { severity: 'high', via: known.map((id) => via(id, 'high')) }, 'react-router-dom': { severity: 'moderate', via: ['react-router'] } } });
assert(known.length === 4 && j.failing.length === 0 && j.accepted.length === 4 && j.accepted.every((a) => a.why.length > 40), 'the four accepted router issues pass, each with its reason written down');
j = judge({ vulnerabilities: { 'react-router': { severity: 'high', via: [...known.map((id) => via(id, 'high')), via('GHSA-new0-new0-new0', 'high', 'A new one')] } } });
assert(j.failing.length === 1 && j.failing[0].id === 'GHSA-new0-new0-new0', 'a NEW issue in the same package is not covered by the old acceptance, and fails');
j = judge({ vulnerabilities: { undici: { severity: 'high', via: [via('GHSA-aaaa-bbbb-cccc', 'high')] }, cookie: { severity: 'low', via: [via('GHSA-dddd-eeee-ffff', 'low')] }, zod: { severity: 'critical', via: [via('GHSA-gggg-hhhh-iiii', 'critical')] } } });
assert(j.failing.map((f) => f.package).sort().join() === 'undici,zod' && j.lower === 1, 'a high or critical issue in any other package fails; lower ones are counted but do not fail');
assert(judge({ vulnerabilities: {} }).failing.length === 0 && judge({}).failing.length === 0, 'a clean report passes');
const pkg = JSON.parse(read('package.json'));
assert(pkg.overrides['undici@^6'] === '6.29.1' && pkg.overrides['brace-expansion@^5'] === '5.1.2' && pkg.overrides['zod@^4'] === '4.6.7' && pkg.dependencies.cookie === '^0.7.2', 'the pinned package versions are the fixed ones');

console.log('\n[3] wired into the pipeline');
const ci = read('.github/workflows/ci.yml');
assert(ci.indexOf('- name: Check the live site') > ci.indexOf('vercel@latest deploy --prod') && /run: node scripts\/check-live-site\.mjs https:\/\/www\.joinivy\.ai/.test(ci), 'the live site is checked straight after every deploy');
assert(/- name: Known issues in packages \(report only\)\s+continue-on-error: true\s+run: npm audit --omit=dev --audit-level=high/.test(ci), 'the deploy pipeline reports package issues without blocking a deploy');
assert(/concurrency:\s+group: ci-\$\{\{ github\.ref \}\}\s+cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}/.test(ci) && !/cancel-in-progress: true/.test(ci), 'a newer push replaces a pull request run, but a deploy in progress on main is never cancelled');
const weekly = read('.github/workflows/dependency-audit.yml');
assert(/cron: '0 15 \* \* 1'/.test(weekly) && /workflow_dispatch:/.test(weekly) && /run: node scripts\/audit-production\.mjs/.test(weekly) && /permissions:\s+contents: read/.test(weekly), 'the weekly audit runs every Monday, can be started by hand, and can only read the code');

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
