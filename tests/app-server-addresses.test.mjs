// The app never calls the server by a bare '/api/...' address.
//
// On the web the app and its server share an address, so '/api/...' works.
// Inside the iPhone app the page's own address is the app bundle, so a bare
// '/api/...' points at nothing: the request fails, or the whole screen is
// sent to a blank page. That is how "Delete account", "Email me a copy",
// buying a package from the booking page and "Sign out" on the error screen
// were all broken in the iPhone app while working on the web.
//
// Every server call goes through api.get/post (src/lib/api.js), or builds
// its address with apiUrl() (src/lib/apiUrl.js).
//
//   [1] no bare address in a fetch, a link or a redirect, anywhere in src
//   [2] apiUrl() gives the web and the iPhone app the right address
//   [3] the screens that were broken use the signed-in request helper
//   [4] the public checkout calls still send no sign-in (only the address
//       changed; who the buyer is treated as did not)
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/app-server-addresses.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(jsx?|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
// Comments explain the rule and quote the bad form; only code is checked.
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|\s)\/\/.*$/gm, '$1');

// A quote, then /api/ : the start of a bare server address.
const BARE = String.raw`\s*['"\x60]/api/`;
const RULES = [
  { what: 'fetch(...) with a bare address', re: new RegExp(String.raw`\bfetch\(` + BARE) },
  { what: 'a link (href) to a bare address', re: new RegExp(String.raw`\bhref\s*[=:]\s*\{?` + BARE) },
  { what: 'sending the screen to a bare address', re: new RegExp(String.raw`\blocation(\.href)?\s*=` + BARE) },
  { what: 'location.assign/replace with a bare address', re: new RegExp(String.raw`\blocation\.(assign|replace)\(` + BARE) },
  { what: 'window.open with a bare address', re: new RegExp(String.raw`\bwindow\.open\(` + BARE) },
  { what: 'a form posting to a bare address', re: new RegExp(String.raw`\baction\s*=\s*\{?` + BARE) },
];

async function run() {
  // ════════════════════════════════════════════════════════════════
  console.log('\n[1] no bare server address in app code');
  const files = walk(path.join(root, 'src'));
  assert(files.length > 200, `scanned the app's source (${files.length} files)`);
  for (const rule of RULES) {
    const hits = [];
    for (const f of files) {
      const lines = code(fs.readFileSync(f, 'utf8')).split('\n');
      // A call's first argument may sit on the next line: check pairs.
      lines.forEach((line, i) => {
        if (rule.re.test(line) || rule.re.test(`${line}\n${lines[i + 1] || ''}`.replace(/\n\s*/, ''))) hits.push(`${path.relative(root, f)}:${i + 1}`);
      });
    }
    assert(hits.length === 0, `no ${rule.what}${hits.length ? `: ${[...new Set(hits)].slice(0, 6).join(', ')}` : ''}`);
  }
  // The rules really do catch the forms that were in the code before.
  const before = [
    "const res = await fetch('/api/account/delete', {",
    "await fetch(`/api/site/${h}/products`)",
    "const res = await fetch(\n        '/api/calendar/public/contact?slug=' + x,".replace(/\n\s*/, ''),
    '<a href="/api/account/export" download',
    "window.location.href = `/api/admin/export?kind=${k}`;",
    '<a href={`/api/me/export`}>',
  ];
  assert(before.every((line) => RULES.some((r) => r.re.test(line))), 'each form that used to be in the code is recognised');
  const fine = ["await fetch(apiUrl('/account/export'))", "<a href={apiUrl('/me/export')} download", "handleUploadUrl: '/api/messages/upload-token',", 'connectHref="/api/finance/stripe-oauth-init"', '<a href="/account">', "fetch(`${API_BASE}/api${path}`, {"];
  assert(fine.every((line) => !RULES.some((r) => r.re.test(line))), 'the right forms, and addresses handed to a helper that handles the phone, are left alone');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[2] apiUrl()');
  const src = read('src/lib/apiUrl.js');
  assert(!/^\s*import\s/m.test(src), 'has no imports, so public pages can use it without the signed-in request code');
  const load = async (base) => import(`data:text/javascript;base64,${Buffer.from(
    src.replace('import.meta.env.VITE_API_BASE_URL', JSON.stringify(base))).toString('base64')}`);
  const web = await load('');
  const phone = await load('https://www.joinivy.ai/');
  assert(web.apiUrl('/account/export') === '/api/account/export', 'on the web: the same relative address as before');
  assert(phone.apiUrl('/account/export') === 'https://www.joinivy.ai/api/account/export', "in the iPhone app: the server's full address");
  assert(phone.apiUrl('/calendar/public/x?slug=a b') === 'https://www.joinivy.ai/api/calendar/public/x?slug=a b', 'the rest of the address is passed through untouched');
  const apiSrc = read('src/lib/api.js');
  assert(/import \{ API_BASE, apiUrl \} from '\.\/apiUrl\.js';/.test(apiSrc) && !/const API_BASE\s*=/.test(apiSrc), 'api.get/post use that same base, not a second copy');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[3] the screens that were broken in the iPhone app');
  const account = code(read('src/features/account/AccountPage.jsx'));
  assert(/api\.post\('\/account\/delete',\s*\{\s*confirmEmail/.test(account), 'Delete account goes through the signed-in request helper');
  assert(/api\.post\('\/account\/export'\)/.test(account), 'so does "Email me a copy" on the account screen');
  assert(/\{!isNative\(\) && \(\s*<button[^>]*onClick=\{downloadExport\}/.test(account), '"Download my data" is not offered in the app, which cannot save a file');
  const paywall = code(read('src/features/billing/Paywall.jsx'));
  assert(/api\.post\('\/account\/export'\)/.test(paywall), '"Email me a copy" on the paywall goes through the helper');
  assert(/isNative\(\) \? \(\s*<button[^>]*onClick=\{emailExport\}/.test(paywall), 'the paywall offers "Email my data" in the app in place of a download link');
  const app = code(read('src/App.jsx'));
  assert(/api\.post\('\/auth\/logout'\)/.test(app) && /clearNativeAuthToken\(\)/.test(app), "Sign out on the error screen reaches the server and clears the app's saved sign-in");
  const onboarding = code(read('src/features/onboarding/OnboardingPage.jsx'));
  assert(/api\.get\('\/finance\/stripe-oauth-init\?mode=json&from=app'\)/.test(onboarding) && /openInSystemBrowser\(r\.url\)/.test(onboarding), 'connecting card payments during setup asks the server for the address, then opens the browser');
  const finance = code(read('src/features/finance/Finance.jsx'));
  assert(/if \(isNative\(\)\) \{\s*showNotice\(/.test(finance), 'a year-end export in the app explains itself instead of sending the screen to a blank page');
  const notice = (read('src/features/finance/Finance.jsx').match(/showNotice\('(Exports download[^']*)'\)/) || [])[1] || '';
  assert(notice.length > 20 && !/[—–]/.test(notice), 'in plain words, with no em or en dashes');

  // ════════════════════════════════════════════════════════════════
  console.log('\n[4] public checkout calls still send no sign-in');
  const booking = read('src/features/calendar/PublicBooking.jsx');
  for (const route of ['/memberships/checkout', '/packages/checkout', '/gift-cards/checkout', '/programs/checkout']) {
    const i = booking.indexOf(`fetch(apiUrl('${route}')`);
    assert(i > 0 && /credentials:\s*'omit'/.test(booking.slice(i, i + 160)), `${route}: right address, and credentials are still left out`);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
