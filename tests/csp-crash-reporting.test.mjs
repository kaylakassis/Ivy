// Browser crash reports can leave the page.
//
// The app reports browser crashes with the Sentry browser SDK when
// VITE_SENTRY_DSN is set (src/lib/monitoring.js). The SDK posts each report
// straight from the browser to the host named in the DSN. The site's
// content policy lists every host the page may talk to (connect-src), and
// no Sentry host was on it: with a DSN set, the browser blocked every
// report and nothing reached the dashboard, with no error anyone would see.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/csp-crash-reporting.test.mjs
import fs from 'node:fs';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const cfg = JSON.parse(read('vercel.json'));
const csp = cfg.headers.find((h) => h.source === '/(.*)').headers.find((h) => h.key === 'Content-Security-Policy').value;
const directive = (name) => (csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) || '').split(/\s+/).slice(1);

// How a browser matches a host source: same scheme, and either the exact
// host or, for "*.example.com", any host that ends in ".example.com".
function allows(sources, url) {
  const u = new URL(url);
  return sources.some((src) => {
    if (src === "'self'" || src.startsWith("'")) return false;
    const m = /^(https?):\/\/([^/:]+)$/.exec(src);
    if (!m || `${m[1]}:` !== u.protocol) return false;
    return m[2].startsWith('*.') ? u.hostname.endsWith(m[2].slice(1)) : u.hostname === m[2];
  });
}

console.log('\n[1] where the crash reporter sends reports');
const mon = read('src/lib/monitoring.js');
assert(/from '@sentry\/react'/.test(mon) && /dsn = import\.meta\.env\.VITE_SENTRY_DSN/.test(mon) && /Sentry\.init\(\{\s*dsn,/.test(mon), 'the browser SDK is started from VITE_SENTRY_DSN, with no relay through our own server');
assert(!/tunnel\s*:/.test(mon), 'so reports go from the browser to the host in the DSN');

console.log('\n[2] the content policy lets them out');
const connect = directive('connect-src');
// The hosts a DSN can name: United States (current and older form) and the EU region.
const dsnHosts = ['https://o4507000000000000.ingest.us.sentry.io/api/4507000000000001/envelope/', 'https://o123456.ingest.sentry.io/api/7654321/envelope/', 'https://o4507000000000000.ingest.de.sentry.io/api/4507000000000002/envelope/'];
for (const u of dsnHosts) assert(allows(connect, u), `a report to ${new URL(u).hostname} is allowed`);

console.log('\n[3] and nothing else was opened up');
assert(!connect.includes('*') && !connect.includes('https:') && !connect.some((s) => /^https:\/\/\*\.[a-z]+$/.test(s)), 'no catch-all was added to connect-src');
assert(!allows(connect, 'https://evil.example.com/collect') && !allows(connect, 'https://sentry.io.evil.example/x') && !allows(connect, 'https://ingest.sentry.io.evil.example/x'), 'a lookalike host is still blocked');
assert(!allows(connect, 'https://sentry.io/api/1/envelope/') && !allows(connect, 'https://docs.sentry.io/'), "only Sentry's report-intake hosts, not the rest of its site");
assert(!allows(connect, 'http://o1.ingest.sentry.io/x'), 'https only');
for (const keep of ["'self'", 'https://api.stripe.com', 'https://blob.vercel-storage.com', 'https://nominatim.openstreetmap.org']) assert(connect.includes(keep), `${keep} is still allowed`);
assert(!directive('script-src').some((s) => /sentry/.test(s)), 'no script is loaded from Sentry (the SDK ships inside the app)');
assert(/object-src 'none'/.test(csp) && /frame-ancestors 'none'/.test(csp) && /base-uri 'self'/.test(csp), 'the rest of the policy is as it was');

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
