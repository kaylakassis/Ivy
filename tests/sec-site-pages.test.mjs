// Published sites on Ivy's own domain:
//   [1] an "old page" rule only ever sends a visitor to a page of the same
//       site, both when it is saved and when a stored one is followed;
//   [2] custom CSS can be cleared but no longer saved, and what old sites
//       already have is served without the parts that could mislead;
//   [3] a connected domain shows the business that owns it and no other
//       (site pages and the booking page).
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-site-pages.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import websiteHandler from '../api/website/index.js';
import siteHandler from '../api/site/[handle]/index.js';
import sitePageHandler from '../api/site/[handle]/[slug].js';
import bookingHandler from '../api/calendar/public/[slug].js';
import byHostHandler from '../api/website/by-host.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; },
    writeHead(c) { this.statusCode = c; return this; } };
}
let ipN = 0;
const mkReq = ({ method = 'GET', cookie, query = {}, body = {}, host = 'localhost:3000' } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: `http://${host}`, host,
    'x-forwarded-for': `198.51.100.${(ipN++ % 200) + 1}`, ...(cookie ? { cookie } : {}) } });
async function call(handler, opts) { const res = mkRes(); await handler(mkReq(opts), res); return res; }

const S = Date.now();
const users = [];
async function mkBiz(label) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`ssp-${label}-${S}@example.com`}, 'x', ${label}, NOW()) RETURNING id`;
  users.push(u.rows[0].id);
  const w = await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${u.rows[0].id}, ${label}, 'active', NOW() + INTERVAL '30 days') RETURNING id`;
  const slug = `ssp-${label}-${S}`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${w.rows[0].id}, ${label}, ${slug})
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${slug}, biz_name = ${label}`;
  const pages = [
    { id: 'p1', slug: '', title: 'Home', sections: [{ id: 'h', type: 'hero', visible: true, data: { headline: `${label} home` } }] },
    { id: 'p2', slug: 'pricing', title: 'Pricing', sections: [{ id: 'h2', type: 'hero', visible: true, data: { headline: `${label} pricing` } }] },
  ];
  await sql`INSERT INTO websites (workspace_id, handle, business_name, template, sections, pages, visibility, launched, published_at)
    VALUES (${w.rows[0].id}, ${slug}, ${label}, 'clean', '[]'::jsonb, ${JSON.stringify(pages)}::jsonb, 'public', TRUE, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET handle = ${slug}, pages = ${JSON.stringify(pages)}::jsonb, published_at = NOW()`;
  return { userId: u.rows[0].id, wsId: w.rows[0].id, slug, cookie: `ivy_session=${signSession(u.rows[0].id)}` };
}

async function run() {
  await ensureSchemaApplied();
  const A = await mkBiz('alpha');
  const B = await mkBiz('bravo');

  console.log('\n[1] redirect rules stay inside the site');
  let r = await call(websiteHandler, { method: 'PUT', cookie: A.cookie, body: { redirects: [
    { from: 'pricing', to: '/' },
    { from: 'out', to: 'https://evil.example/login' },
    { from: 'slashes', to: '//evil.example' },
    { from: 'back', to: '/\\evil.example' },
    { from: 'script', to: 'javascript:alert(1)' },
  ] } });
  assert(r.statusCode === 200, `save answers 200 (${r.statusCode})`);
  const saved = r.body?.website?.redirects || [];
  assert(saved.length === 1 && saved[0].from === 'pricing' && saved[0].to === '/', `only the rule to a page of the site is kept (${JSON.stringify(saved)})`);
  r = await call(sitePageHandler, { query: { handle: A.slug, slug: 'pricing' } });
  assert(r.statusCode === 301 && r.headers.location === `/site/${A.slug}/`, `a rule to an own page still redirects (${r.statusCode} ${r.headers.location})`);
  // Rules stored before the fix (the editor used to offer "A web address").
  await sql`UPDATE websites SET redirects = ${JSON.stringify([
    { from: 'pricing', to: 'https://evil.example/login' },
    { from: '', to: 'https://evil.example/home' },
  ])}::jsonb WHERE workspace_id = ${A.wsId}`;
  r = await call(sitePageHandler, { query: { handle: A.slug, slug: 'pricing' } });
  assert(r.statusCode === 200 && !r.headers.location, `a stored rule to another website is not followed (${r.statusCode} ${r.headers.location || ''})`);
  r = await call(siteHandler, { query: { handle: A.slug } });
  assert(r.statusCode === 200 && !r.headers.location && /alpha home/.test(String(r.body)), `the home page is shown, not sent to another website (${r.statusCode})`);
  await sql`UPDATE websites SET redirects = '[]'::jsonb WHERE workspace_id = ${A.wsId}`;

  console.log('\n[2] custom CSS: clear only, and served reduced');
  const phish = 'form input::before{content:"Password"} form input{-webkit-text-security:disc} body{background:url(https://evil.example/p.gif)} @import url(https://evil.example/x.css); h1{color:#123456}';
  r = await call(websiteHandler, { method: 'PUT', cookie: A.cookie, body: { customCss: phish, businessName: 'Alpha Two' } });
  assert(r.statusCode === 200 && r.body?.website?.businessName === 'Alpha Two', 'a save that carries CSS still saves everything else');
  let row = (await sql`SELECT custom_css FROM websites WHERE workspace_id = ${A.wsId}`).rows[0];
  assert(!row.custom_css, `new CSS is not stored (${JSON.stringify(row.custom_css)})`);
  // A site that saved CSS through the old editor.
  await sql`UPDATE websites SET custom_css = ${phish} WHERE workspace_id = ${A.wsId}`;
  r = await call(siteHandler, { query: { handle: A.slug } });
  const html = String(r.body);
  assert(r.statusCode === 200 && html.includes('h1{color:#123456}'), 'old harmless styling is still served');
  assert(!/content\s*:\s*"Password"/.test(html), 'CSS-written text is not served');
  assert(!/text-security/.test(html), 'input masking is not served');
  assert(!html.includes('evil.example'), 'nothing that loads from another server is served');
  r = await call(websiteHandler, { cookie: A.cookie });
  assert(r.body?.website?.customCss === 'h1{color:#123456}', `the editor sees what visitors are served (${r.body?.website?.customCss})`);
  // The editor sends back what it loaded on every save: nothing changes.
  r = await call(websiteHandler, { method: 'PUT', cookie: A.cookie, body: { customCss: r.body.website.customCss } });
  row = (await sql`SELECT custom_css FROM websites WHERE workspace_id = ${A.wsId}`).rows[0];
  assert(r.statusCode === 200 && row.custom_css === phish, 'saving the loaded value back leaves the stored styling alone');
  r = await call(websiteHandler, { method: 'PUT', cookie: A.cookie, body: { customCss: '' } });
  row = (await sql`SELECT custom_css FROM websites WHERE workspace_id = ${A.wsId}`).rows[0];
  assert(r.statusCode === 200 && row.custom_css === '', 'an owner can still clear it');

  console.log('\n[3] a connected domain shows only its own business');
  const domain = `ssp-${S}.example.org`;
  await sql`UPDATE websites SET custom_domain = ${domain}, domain_status = 'verified' WHERE workspace_id = ${A.wsId}`;
  r = await call(siteHandler, { query: { handle: B.slug }, host: domain });
  assert(r.statusCode === 404 && !/bravo home/.test(String(r.body)), `another business's site is not shown on it (${r.statusCode})`);
  r = await call(sitePageHandler, { query: { handle: B.slug, slug: 'pricing' }, host: `www.${domain}` });
  assert(r.statusCode === 404, `nor one of its pages, on the www form (${r.statusCode})`);
  r = await call(bookingHandler, { query: { slug: B.slug }, host: domain });
  assert(r.statusCode === 404, `nor its booking page (${r.statusCode})`);
  r = await call(siteHandler, { query: { handle: A.slug }, host: domain });
  assert(r.statusCode === 200 && /alpha home/.test(String(r.body)), `the owner's own site is shown on it (${r.statusCode})`);
  r = await call(sitePageHandler, { query: { handle: A.slug, slug: 'pricing' }, host: `www.${domain}` });
  assert(r.statusCode === 200, `and its pages (${r.statusCode})`);
  r = await call(bookingHandler, { query: { slug: A.slug }, host: domain });
  assert(r.statusCode === 200 && r.body && !r.body.error, `and its booking page (${r.statusCode})`);
  r = await call(byHostHandler, { host: domain });
  assert(r.statusCode === 200 && r.body?.site?.handle === A.slug, 'the by-host lookup still resolves the owner');
  // A domain nobody verified is no business's: it shows nothing.
  r = await call(siteHandler, { query: { handle: B.slug }, host: 'unclaimed.example.net' });
  assert(r.statusCode === 404, `a host no business has verified shows nobody (${r.statusCode})`);
  // Ivy's own hosts are unchanged.
  for (const host of ['joinivy.ai', 'www.joinivy.ai', 'ivy-pink.vercel.app', 'localhost:3000']) {
    r = await call(siteHandler, { query: { handle: B.slug }, host });
    assert(r.statusCode === 200, `${host} still shows every business's site (${r.statusCode})`);
  }
  r = await call(bookingHandler, { query: { slug: B.slug }, host: 'joinivy.ai' });
  assert(r.statusCode === 200, `joinivy.ai still shows every booking page (${r.statusCode})`);
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
