// Checks that the live site is actually working. The deploy pipeline runs
// this straight after every deploy (.github/workflows/ci.yml), so a deploy
// that built fine but serves a broken site is noticed within minutes, by an
// email from GitHub, not by a customer.
//
//   node scripts/check-live-site.mjs                       (https://www.joinivy.ai)
//   node scripts/check-live-site.mjs https://some-preview.vercel.app
//
// It only reads public pages and asks questions any visitor could ask. It
// signs in to nothing, changes nothing and sends no data.
import { pathToFileURL } from 'node:url';

export const DEFAULT_SITE = 'https://www.joinivy.ai';

const isHtml = (r) => /text\/html/i.test(r.type);
const isJson = (r) => r.json && typeof r.json === 'object';

// name: what a person would call it. path: what is asked for.
// ok(r): true when the answer is right. r = { status, type, text, json, headers }.
export const CHECKS = [
  { name: 'The server and the database answer', path: '/api/health',
    ok: (r) => r.status === 200 && isJson(r) && r.json.status === 'ok' && r.json.db === 'ok' },
  { name: 'The home page loads', path: '/',
    ok: (r) => r.status === 200 && isHtml(r) && /<div id="root"/.test(r.text) && /Ivy/.test(r.text) },
  { name: 'The home page is sent with its security headers', path: '/',
    ok: (r) => !!r.headers['strict-transport-security'] && r.headers['x-content-type-options'] === 'nosniff' && !!r.headers['content-security-policy'] },
  { name: 'The app itself (its main script) loads', path: '/', follow: 'script',
    ok: (r) => r.status === 200 && /javascript/i.test(r.type) && r.text.length > 10000 },
  { name: 'Pricing page', path: '/pricing', ok: (r) => r.status === 200 && isHtml(r) && /Ivy/.test(r.text) },
  { name: 'Features page', path: '/features', ok: (r) => r.status === 200 && isHtml(r) && /Ivy/.test(r.text) },
  { name: 'Terms of Service page', path: '/terms', ok: (r) => r.status === 200 && isHtml(r) && /Terms of Service/.test(r.text) },
  { name: 'Privacy Policy page', path: '/privacy', ok: (r) => r.status === 200 && isHtml(r) && /Privacy Policy/.test(r.text) },
  { name: 'The sign-up form can start (it gets its one-time token)', path: '/api/early-access/status',
    ok: (r) => r.status === 200 && isJson(r) && typeof r.json.formToken === 'string' && r.json.formToken.length > 20 },
  { name: 'Someone who is not signed in is told so, not let in', path: '/api/auth/me',
    ok: (r) => r.status === 401 },
  { name: 'The operator console is closed to visitors', path: '/api/admin/new-signups',
    ok: (r) => r.status === 401 || r.status === 403 || r.status === 404 },
  { name: 'Scheduled jobs cannot be started by visitors', path: '/api/cron/db-prune',
    ok: (r) => r.status === 401 || r.status === 403 },
  { name: 'robots.txt', path: '/robots.txt', ok: (r) => r.status === 200 && /Sitemap:/i.test(r.text) && /User-agent:/i.test(r.text) },
  { name: 'Sitemap', path: '/sitemap.xml', ok: (r) => r.status === 200 && /<urlset|<sitemapindex/.test(r.text) },
];

async function ask(fetchImpl, url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { redirect: 'follow', signal: ctrl.signal, headers: { accept: 'text/html,application/json;q=0.9,*/*;q=0.8' } });
    const text = await res.text();
    const type = res.headers.get('content-type') || '';
    let json = null;
    if (/json/i.test(type)) { try { json = JSON.parse(text); } catch { /* not JSON after all */ } }
    const headers = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    return { status: res.status, type, text, json, headers };
  } finally {
    clearTimeout(timer);
  }
}

// The address of the app's main script, read out of the page that loads it.
export function mainScriptOf(html) {
  const m = /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(String(html || ''));
  return m ? m[1] : null;
}

async function runOne(check, site, { fetchImpl, timeoutMs }) {
  let r = await ask(fetchImpl, new URL(check.path, site).href, timeoutMs);
  if (check.follow === 'script') {
    const src = mainScriptOf(r.text);
    if (!src) return { passed: false, detail: 'the page does not name its main script' };
    r = await ask(fetchImpl, new URL(src, site).href, timeoutMs);
  }
  return check.ok(r) ? { passed: true } : { passed: false, detail: `answered ${r.status}${r.type ? ` (${r.type.split(';')[0]})` : ''}` };
}

// { ok, results: [{ name, path, passed, detail, attempts }] }
export async function checkSite(site = DEFAULT_SITE, { fetchImpl = fetch, attempts = 5, waitMs = 10000, timeoutMs = 20000, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const results = [];
  for (const check of CHECKS) {
    let last = { passed: false, detail: 'not tried' };
    let n = 0;
    // A fresh deploy can take a moment to answer everywhere: try a few times
    // before calling it broken.
    while (n < attempts) {
      n++;
      try { last = await runOne(check, site, { fetchImpl, timeoutMs }); }
      catch (e) { last = { passed: false, detail: e?.name === 'AbortError' ? 'no answer in time' : `could not be reached (${String(e?.message || e).slice(0, 80)})` }; }
      if (last.passed) break;
      if (n < attempts) await sleep(waitMs);
    }
    results.push({ name: check.name, path: check.path, passed: last.passed, detail: last.detail || null, attempts: n });
    log(`${last.passed ? 'ok  ' : 'FAIL'}  ${check.name}  [${check.path}]${last.passed ? '' : `  ${last.detail}`}`);
  }
  return { ok: results.every((r) => r.passed), results };
}

async function main() {
  const site = (process.argv[2] || process.env.SITE_URL || DEFAULT_SITE).replace(/\/+$/, '');
  if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(site)) { console.error('That does not look like a site address.'); process.exit(2); }
  console.log(`Checking ${site}`);
  const { ok, results } = await checkSite(site, { log: (line) => console.log(line) });
  const failed = results.filter((r) => !r.passed);
  if (ok) { console.log(`\nAll ${results.length} checks passed.`); return; }
  console.log(`\n${failed.length} of ${results.length} checks failed.`);
  // GitHub shows this line at the top of the run and in its email.
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=The live site failed its checks after this deploy::${failed.map((f) => `${f.name} (${f.detail})`).join('; ')}. To go back to the previous version: Vercel, Deployments, open the one before this, Promote to Production.`);
  }
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
