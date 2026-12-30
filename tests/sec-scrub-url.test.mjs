// Secret links must not reach the error service. Many of Ivy's links are
// the key itself (/sign/<token>, /invoice/<token>, a calendar feed
// address, ?token=...). The browser's error reports carried the page
// address, every request the page made and the error text; the server's
// carried the request path. Both are now scrubbed first.
//   [1] scrubUrl: token paths, secret query values, opaque values
//   [2] what must stay readable (record ids, slugs, ordinary pages)
//   [3] scrubText: addresses inside error messages
//   [4] a whole browser report and its breadcrumbs
//   [5] the browser setup uses it
//   [6] the server's report goes out without the token
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-scrub-url.test.mjs
import fs from 'node:fs';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// Not there before the fix: the "before" run still loads, and fails on it.
const same = (v) => v;
let lib = {};
try { lib = await import('../src/lib/scrubUrl.js'); } catch { /* before the fix */ }
const scrubUrl = lib.scrubUrl || same;
const scrubText = lib.scrubText || same;
const scrubEvent = lib.scrubEvent || same;
const scrubBreadcrumb = lib.scrubBreadcrumb || same;

const TOK = 'q7Zr2mXw9LpA4tGh8NcYb3VdK6sJfE1u';            // a link token
const HEX = 'a3f91c0b7d2e4f6a8b1c3d5e7f9a0b2c4d6e8f0a1b3c5d7e'; // a feed token
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJkIjoiYWJjIiwiayI6InNvdXJjZSJ9.c2lnbmF0dXJlLXBhcnQtaGVyZQ';
const UUID = '3f2b8c1e-9a4d-4e7f-8b21-6c5d4e3f2a1b';
const clean = (s) => !String(s).includes(TOK) && !String(s).includes(HEX) && !String(s).includes(JWT);

console.log('\n[1] scrubUrl');
for (const p of ['sign', 'invoice', 'quote', 'review', 'exit', 'shops/invite', 'invite/group', 'helper/invite']) {
  const out = scrubUrl(`https://www.joinivy.ai/${p}/${TOK}`);
  assert(clean(out) && out === `https://www.joinivy.ai/${p}/[redacted]`, `/${p}/<token> (${out})`);
}
for (const p of ['api/sign', 'api/invoice-pay', 'api/invoice-view', 'api/quote-view', 'api/review', 'api/calendar/feed']) {
  const out = scrubUrl(`/${p}/${p.includes('feed') ? HEX : TOK}?x=1`);
  assert(clean(out) && out === `/${p}/[redacted]?x=1`, `/${p}/<token> (${out})`);
}
assert(scrubUrl('/sign/short1') === '/sign/[redacted]' && scrubUrl('/api/review/abc/submit') === '/api/review/[redacted]/submit', 'a short token after a known path is taken out too, and what follows it stays');
for (const name of ['token', 't', 's', 'invite', 'autopay', 'session_id', 'rebook', 'code', 'state', 'email']) {
  const out = scrubUrl(`https://www.joinivy.ai/page?tab=billing&${name}=abc123&x=1`);
  assert(out === `https://www.joinivy.ai/page?tab=billing&${name}=[redacted]&x=1`, `?${name}= (${out})`);
}
assert(scrubUrl(`/me/invoices?autopay=${TOK}`) === '/me/invoices?autopay=[redacted]', 'the autopay approval link');
assert(scrubUrl(`/reset-password?token=${TOK}`) === '/reset-password?token=[redacted]' && scrubUrl(`/api/unsubscribe?token=${TOK}`) === '/api/unsubscribe?token=[redacted]', 'password reset and unsubscribe links');
assert(scrubUrl(`https://www.joinivy.ai/api/documents/file?t=${JWT}`) === 'https://www.joinivy.ai/api/documents/file?t=[redacted]', 'a document file link');
assert(scrubUrl(`/api/calendar/invite?b=${UUID}&s=${HEX}`) === `/api/calendar/invite?b=${UUID}&s=[redacted]`, 'a calendar invite link keeps the booking id, loses the signature');
assert(clean(scrubUrl(`/somewhere/new?whatever=${TOK}`)) && clean(scrubUrl(`/somewhere/${TOK}/new`)) && clean(scrubUrl(`/x?y=${encodeURIComponent(JWT)}`)), 'a long opaque value is taken out wherever it is, whatever it is called');
assert(scrubUrl(`https://www.joinivy.ai/app#access_token=${TOK}&type=x`) === 'https://www.joinivy.ai/app#access_token=[redacted]&type=x' && clean(scrubUrl(`/app#/sign/${TOK}`)), 'after the # too');
assert(scrubUrl(`capacitor://localhost/sign/${TOK}?token=${TOK}`) === 'capacitor://localhost/sign/[redacted]?token=[redacted]', 'the phone app\'s addresses');

console.log('\n[2] what stays readable');
for (const u of ['/dashboard', '/calendar?date=2026-08-14', '/finance?invoice=' + UUID, `/me/programs/${UUID}`, '/book/bright-and-co', '/site/the-best-hair-salon-in-san-francisco',
  'https://www.joinivy.ai/admin?tab=waitlist', '/api/clients?q=mia&limit=20', '/clients?id=' + UUID, 'https://www.joinivy.ai/assets/PublicBookingConfirmation-BxK29dkA7fQz.js', '/invoice', '/sign/', '']) {
  assert(scrubUrl(u) === u, `unchanged: ${u || '(empty)'}`);
}
assert(scrubUrl(null) === null && scrubUrl(undefined) === undefined && scrubUrl(42) === 42, 'non-text passes through');

console.log('\n[3] addresses inside text');
let out = scrubText(`Failed to fetch https://www.joinivy.ai/api/sign/${TOK}: 500`);
assert(out === 'Failed to fetch https://www.joinivy.ai/api/sign/[redacted]: 500', `an error message (${out})`);
out = scrubText(`GET /api/invoice-pay/${TOK} failed, then "/quote/${TOK}?x=1" and (/review/${TOK}).`);
assert(clean(out) && /\/api\/invoice-pay\/\[redacted\] failed/.test(out) && /"\/quote\/\[redacted\]\?x=1"/.test(out) && /\(\/review\/\[redacted\]\)\./.test(out), `bare paths, quoted and bracketed (${out})`);
assert(scrubText('Cannot read properties of undefined (reading "name")') === 'Cannot read properties of undefined (reading "name")' && scrubText('1/2 done, and/or a=b') === '1/2 done, and/or a=b', 'ordinary text is left alone');

console.log('\n[4] a whole browser report');
const frames = [{ filename: `https://www.joinivy.ai/assets/SignPage-Dk39fjA0qLmZ.js`, function: 'submit', lineno: 1, colno: 2, in_app: true }];
const event = {
  event_id: 'a'.repeat(32),
  message: `Signing failed at /sign/${TOK}`,
  transaction: `/sign/${TOK}`,
  request: { url: `https://www.joinivy.ai/sign/${TOK}?token=${TOK}`, query_string: `token=${TOK}&tab=1`, headers: { Referer: `https://www.joinivy.ai/invoice/${TOK}`, 'User-Agent': 'UA' } },
  exception: { values: [{ type: 'Error', value: `Request to /api/sign/${TOK} failed`, stacktrace: { frames } }] },
  breadcrumbs: [
    { category: 'navigation', data: { from: `/invoice/${TOK}`, to: `/sign/${TOK}` } },
    { category: 'fetch', data: { method: 'GET', url: `https://www.joinivy.ai/api/calendar/feed/${HEX}`, status_code: 500 } },
    { category: 'console', message: `opened /quote/${TOK}` },
  ],
  contexts: { extra: { link: `https://www.joinivy.ai/api/documents/file?t=${JWT}`, invoiceId: UUID } },
  tags: { url: `/review/${TOK}` },
  spans: [{ description: `GET https://www.joinivy.ai/api/quote-view/${TOK}`, data: { 'http.url': `https://www.joinivy.ai/api/quote-view/${TOK}`, 'http.query': `?token=${TOK}` } }],
};
const sent = scrubEvent(structuredClone(event));
assert(!!sent && clean(JSON.stringify(sent)), 'no token anywhere in the report');
assert(sent?.request?.url === 'https://www.joinivy.ai/sign/[redacted]?token=[redacted]' && sent?.request?.query_string === 'token=[redacted]&tab=1' && sent?.request?.headers?.Referer === 'https://www.joinivy.ai/invoice/[redacted]', 'page address, query and referrer');
assert(sent?.exception?.values?.[0]?.value === 'Request to /api/sign/[redacted] failed' && sent?.message === 'Signing failed at /sign/[redacted]' && sent?.transaction === '/sign/[redacted]', 'error text and page name');
assert(sent?.breadcrumbs?.[0]?.data?.to === '/sign/[redacted]' && sent?.breadcrumbs?.[1]?.data?.url === 'https://www.joinivy.ai/api/calendar/feed/[redacted]' && sent?.breadcrumbs?.[2]?.message === 'opened /quote/[redacted]', 'page moves, requests and console lines');
assert(JSON.stringify(sent?.exception?.values?.[0]?.stacktrace?.frames) === JSON.stringify(frames) && sent?.event_id === event.event_id && sent?.contexts?.extra?.invoiceId === UUID && sent?.breadcrumbs?.[1]?.data?.status_code === 500, 'code locations, ids and numbers are untouched');
const crumb = scrubBreadcrumb({ category: 'xhr', data: { url: `/api/invoice-view/${TOK}`, method: 'GET' } });
assert(crumb?.data?.url === '/api/invoice-view/[redacted]' && crumb.data.method === 'GET', 'a breadcrumb on its own');
const frozen = Object.freeze({ request: Object.freeze({ url: `/sign/${TOK}` }) });
let threw = false; let back;
try { back = scrubEvent(frozen); } catch { threw = true; }
assert(!threw && back === frozen && scrubEvent(null) === null, 'a report it cannot change is still returned, never dropped');

console.log('\n[5] the browser setup uses it');
const src = fs.readFileSync(new URL('../src/lib/monitoring.js', import.meta.url), 'utf8');
const init = src.slice(src.indexOf('Sentry.init('), src.indexOf('_ready = true'));
assert(/beforeSend:\s*scrubEvent/.test(init) && /beforeBreadcrumb:\s*scrubBreadcrumb/.test(init) && /beforeSendTransaction:\s*scrubEvent/.test(init), 'errors, page-speed reports and breadcrumbs all pass through the scrubber');
assert(/from '\.\/scrubUrl\.js'/.test(src), 'from src/lib/scrubUrl.js');

console.log('\n[6] the server\'s report');
process.env.SENTRY_DSN = 'https://publickey123@o1.ingest.example.invalid/4507';
const bodies = [];
globalThis.fetch = async (url, init = {}) => { bodies.push({ url: String(url), body: String(init.body || '') }); return new Response('{}', { status: 200 }); };
const { reportError } = await import('../api/_lib/monitoring.js');
const logged = [];
const realError = console.error;
console.error = (...a) => { logged.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
try {
  reportError(new Error('boom in signing'), { req: { method: 'POST', url: `/api/sign/${TOK}?token=${TOK}&step=2`, headers: { 'user-agent': 'UA' } } });
  for (let i = 0; i < 40 && bodies.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
} finally { console.error = realError; }
assert(bodies.length === 1 && bodies[0].url.includes('ingest.example.invalid'), `one report was sent (${bodies.length})`);
assert(bodies.length === 1 && clean(bodies[0].body) && bodies[0].body.includes('/api/sign/[redacted]?token=[redacted]&step=2'), 'it names the route, not the token');
assert(logged.length >= 1 && logged.every(clean), 'and the function log line has no token either');

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
