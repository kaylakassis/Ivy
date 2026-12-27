// The whole app on this machine, for the browser tests: the built site from
// dist/ (served through the same middleware, rewrites and security headers
// as production) with /api/* answered by the real handlers against the test
// database.
//
// Import it from a file started with `--import ./tests/bootstrap.mjs`, which
// is what points the handlers at local Postgres.
//
//   const app = await startLocalApp();
//   const browser = await launchBrowser();
//   ... page.goto(app.url + '/signup') ...
//   await browser.close(); await app.close();
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startDistServer } from '../../scripts/_lib/serve-dist.mjs';
import { createApiResolver } from '../../scripts/_lib/api-routes.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = path.join(ROOT, 'dist');

export function distIsBuilt() {
  return fs.existsSync(path.join(DIST, 'index.html'));
}

const readRaw = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

export async function startLocalApp({ host } = {}) {
  if (!distIsBuilt()) throw new Error('dist/ is not built. Run `npm run build` first: the browser tests drive the built site.');
  const resolveApi = createApiResolver(path.join(ROOT, 'api'));
  const modules = new Map();
  const serverErrors = [];
  const requests = [];

  const api = async (req, res, url) => {
    const hit = resolveApi(url.pathname);
    requests.push(`${req.method} ${url.pathname}`);
    if (!hit) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"Not found"}'); }
    // What the host's Node helpers add to a function's request and response.
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (o) => { if (!res.getHeader('content-type')) res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify(o)); return res; };
    res.send = (s) => { res.end(typeof s === 'string' || Buffer.isBuffer(s) ? s : JSON.stringify(s)); return res; };
    res.redirect = (a, b) => { const [status, to] = typeof a === 'number' ? [a, b] : [307, a]; res.writeHead(status, { location: to }); res.end(); return res; };
    req.query = { ...Object.fromEntries(url.searchParams.entries()), ...hit.params };
    try {
      if (!modules.has(hit.file)) modules.set(hit.file, import(pathToFileURL(hit.file).href));
      const mod = await modules.get(hit.file);
      const handler = mod.default;
      // The host parses a JSON body unless the function opts out (webhooks
      // that verify a signature over the raw bytes read the stream itself).
      const parses = mod.config?.api?.bodyParser !== false;
      if (parses && String(req.headers['content-type'] || '').includes('application/json') && !['GET', 'HEAD'].includes(req.method)) {
        const raw = await readRaw(req);
        try { req.body = raw.length ? JSON.parse(raw.toString('utf8')) : undefined; } catch { req.body = undefined; }
      }
      await handler(req, res);
      if (!res.writableEnded) res.end();
      if (res.statusCode >= 500) serverErrors.push(`${req.method} ${url.pathname} -> ${res.statusCode}`);
    } catch (err) {
      serverErrors.push(`${req.method} ${url.pathname} threw: ${err?.message || err}`);
      if (!res.headersSent) { res.statusCode = 500; res.setHeader('content-type', 'application/json'); }
      if (!res.writableEnded) res.end(JSON.stringify({ error: 'Server error' }));
    }
    return undefined;
  };

  const vercelConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const middleware = await import(pathToFileURL(path.join(ROOT, 'middleware.js')).href);
  const server = await startDistServer({ dist: DIST, mode: 'vercel', vercelConfig, middleware, api, ...(host ? { host } : {}) });
  // Links the server writes into emails and hands to payment pages (verify
  // your email, return here after paying) must lead back to this server.
  process.env.APP_URL = server.url;
  return { ...server, serverErrors, requests };
}

// One Chromium for a test file. Uses the browser the build's pre-render step
// already relies on (playwright-core, a dev dependency).
export async function launchBrowser() {
  // Same place the build's pre-render step installs its browser on a fresh
  // machine (inside node_modules). Read once, when the library loads.
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= '0';
  const { chromium } = await import('playwright-core');
  const executablePath = process.env.PRERENDER_CHROMIUM
    || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
  return chromium.launch({ executablePath, args: ['--no-sandbox'] });
}

// Nothing a browser test does may leave this machine. Every outbound request
// the server side makes (email, SMS, payments, AI) is answered here instead:
// emails are kept so a test can read the link inside one, and anything else
// gets the reply a test registered for that host, or a plain refusal.
//
//   const out = captureOutbound();
//   out.reply('api.stripe.com', (url, init) => ({ status: 200, body: {...} }));
//   ... out.emails.find((m) => m.to.includes(address)) ...
//   out.restore();
export function captureOutbound() {
  const realFetch = globalThis.fetch;
  const emails = [];
  const calls = [];
  const replies = new Map();
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
    calls.push({ host: url.hostname, path: url.pathname, method: init.method || 'GET' });
    if (url.hostname === 'api.resend.com') {
      let mail = {};
      try { mail = JSON.parse(init.body); } catch { /* not JSON */ }
      emails.push({ to: [].concat(mail.to || []), subject: mail.subject || '', html: mail.html || '', text: mail.text || '' });
      return json(200, { id: `email_${emails.length}` });
    }
    const reply = replies.get(url.hostname);
    if (reply) {
      const r = await reply(url, init);
      return json(r.status ?? 200, r.body ?? {});
    }
    return json(503, { error: 'outbound requests are switched off in browser tests' });
  };
  return {
    emails, calls,
    reply: (host, fn) => replies.set(host, fn),
    // The first link in the newest email to an address that matches `pattern`.
    linkFor: (address, pattern) => {
      const mail = [...emails].reverse().find((m) => m.to.some((t) => String(t).includes(address)));
      const hrefs = [...String(mail?.html || '').matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
      return hrefs.find((h) => pattern.test(h)) || null;
    },
    restore: () => { globalThis.fetch = realFetch; },
  };
}

// The two screen sizes every browser test runs at.
export const VIEWPORTS = [
  { name: 'desktop', viewport: { width: 1280, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
];

// Collects what went wrong in a page while a test drove it: script errors,
// and console errors other than the ones a healthy page produces (the
// browser logs every non-2xx response; `expected` lists the API paths whose
// refusals are part of the flow, such as the "who am I" probe for a visitor
// who is not signed in).
export function watchPage(page, { expected = [] } = {}) {
  const problems = [];
  const ok = [/\/api\/auth\/me$/, /\/api\/me$/, ...expected];
  page.on('pageerror', (e) => problems.push(`script error: ${String(e.message).slice(0, 200)}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const url = m.location()?.url || '';
    if (/Failed to load resource/.test(m.text()) && ok.some((re) => re.test(new URL(url, 'http://x').pathname))) return;
    problems.push(`console error: ${m.text().slice(0, 160)} ${url.slice(0, 100)}`);
  });
  return problems;
}
