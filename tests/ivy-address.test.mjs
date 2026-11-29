// A business's own Ivy address: joinivy.ai/<name>.
//   [1] names: shape, and Ivy's own pages are never a business name
//   [2] where a name leads, and that it never leads to the wrong business
//   [3] the address shown to an owner is one that really leads to them
//   [4] new names: one name, one business
//   [5] the route that serves joinivy.ai/<name>
//   [6] the live routing rule, and the app's own fallback
//   [7] what the site and the app say about addresses
//
// Run: node --import ./tests/bootstrap.mjs ./tests/ivy-address.test.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { RESERVED_NAMES, cleanAddressName, isReservedName, resolveIvyAddress, ivyAddressFor, addressNameRefusal } from '../api/_lib/ivyAddress.js';
import addressHandler from '../api/address/[name].js';
import websiteHandler from '../api/website/index.js';
import calendarHandler from '../api/calendar/index.js';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const S = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const HOST = 'localhost:3000';
const made = [];

function mkRes() {
  return { statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } };
}
async function call(handler, { method = 'GET', userId, query = {}, body } = {}) {
  const req = { method, url: '/api/x', query, body, headers: { host: HOST, origin: `http://${HOST}`, 'x-real-ip': '198.51.100.31', 'content-type': 'application/json', ...(userId ? { cookie: `ivy_session=${signSession(userId)}` } : {}) } };
  const res = mkRes(); res.req = req; await handler(req, res); return res;
}
async function mkBusiness(tag, { slug = null, handle = null, published = false } = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`addr-${tag}-${S}@example.com`}, 'x', ${`${tag} Owner`}, NOW(), '2026-11-28', NOW()) RETURNING id`).rows[0].id;
  const ws = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end) VALUES (${uid}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${ws}, ${`${tag} Studio`}, ${slug})
            ON CONFLICT (workspace_id) DO UPDATE SET slug = EXCLUDED.slug, biz_name = EXCLUDED.biz_name`;
  if (handle) await sql`INSERT INTO websites (workspace_id, handle, launched, published_at) VALUES (${ws}, ${handle}, ${published}, ${published ? new Date().toISOString() : null})`;
  made.push({ uid, ws });
  return { uid, ws };
}

async function main() {
  await ensureSchemaApplied();

  console.log('\n[1] names');
  assert(cleanAddressName('Maple-Studio') === 'maple-studio' && cleanAddressName('a') === 'a' && cleanAddressName('-nope') === null && cleanAddressName('has space') === null && cleanAddressName('dot.com') === null && cleanAddressName('x'.repeat(41)) === null && cleanAddressName('') === null,
    'a name is lowercase letters, digits and hyphens, up to 40, never starting or ending with a hyphen');
  const app = read('src/App.jsx');
  const firstLevel = [...new Set([...app.matchAll(/path="\/([a-z0-9-]+)[/"]/g)].map((m) => m[1]))];
  const vercel = JSON.parse(read('vercel.json'));
  const rewriteFirst = vercel.rewrites.map((r) => /^\/([a-z0-9-]+)(?:[/:(]|$)/.exec(r.source)?.[1]).filter(Boolean);
  const publicDirs = readdirSync(new URL('../public', import.meta.url), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const missing = [...new Set([...firstLevel, ...rewriteFirst, ...publicDirs, 'api', 'assets', 'prerender'])].filter((n) => !isReservedName(n));
  assert(missing.length === 0, `every first-level page of the app and the site is reserved, so no business can take it${missing.length ? ': missing ' + missing.join(', ') : ''} (${firstLevel.length} app pages checked)`);
  assert(new Set(RESERVED_NAMES).size === RESERVED_NAMES.length && RESERVED_NAMES.every((n) => cleanAddressName(n) === n), 'the reserved list has no duplicates and only valid names');
  assert(await resolveIvyAddress('dashboard') === null && await resolveIvyAddress('pricing') === null && await resolveIvyAddress('not a name') === null, 'joinivy.ai/dashboard and the like are always Ivy\'s own pages');

  console.log('\n[2] where a name leads');
  const site = `maple-${S}`; const bookOnly = `river-${S}`; const draft = `draft-${S}`; const draftSlug = `draftbook-${S}`;
  const A = await mkBusiness('a', { slug: `maple-book-${S}`, handle: site, published: true });
  const B = await mkBusiness('b', { slug: bookOnly });
  const C = await mkBusiness('c', { slug: draftSlug, handle: draft, published: false });
  let r = await resolveIvyAddress(site);
  assert(r?.kind === 'site' && r.path === `/site/${site}` && r.workspaceId === A.ws, 'a published website\'s name leads to that website');
  r = await resolveIvyAddress(bookOnly);
  assert(r?.kind === 'book' && r.path === `/book/${bookOnly}` && r.workspaceId === B.ws, 'a business with only a booking page: its name leads to the booking page');
  r = await resolveIvyAddress(draft);
  assert(r?.kind === 'book' && r.path === `/book/${draftSlug}` && r.workspaceId === C.ws, 'a website that is not published yet: its name leads to its owner\'s booking page, never to an unpublished site');
  assert(await resolveIvyAddress(`nobody-${S}`) === null, 'a name nobody holds leads nowhere');
  // The same word held by two businesses in the two places (possible for names chosen before this rule).
  const clash = `clash-${S}`;
  const D = await mkBusiness('d', { slug: `d-book-${S}`, handle: clash, published: true });
  const E = await mkBusiness('e', { slug: clash });
  r = await resolveIvyAddress(clash);
  assert(r?.workspaceId === D.ws && r.kind === 'site', 'if two businesses hold the same word, the website holder owns the short address');
  const F = await mkBusiness('f', { slug: `f-book-${S}`, handle: `clash2-${S}`, published: false });
  const G = await mkBusiness('g', { slug: `clash2-${S}` });
  r = await resolveIvyAddress(`clash2-${S}`);
  assert(r?.workspaceId === F.ws, 'even when that website is not published yet, the name never opens the other business\'s booking page');

  console.log('\n[3] the address an owner is shown');
  let a = await ivyAddressFor(A.ws);
  assert(a?.name === site && a.display === `joinivy.ai/${site}` && a.url === `https://joinivy.ai/${site}` && a.kind === 'site', 'an owner with a published site is shown joinivy.ai/<site name>');
  a = await ivyAddressFor(B.ws);
  assert(a?.name === bookOnly && a.kind === 'book', 'an owner with only a booking page is shown joinivy.ai/<booking name>');
  a = await ivyAddressFor(E.ws);
  assert(a === null, 'an owner whose word leads to someone else is shown no short address (they keep their longer link, which always works)');
  a = await ivyAddressFor(G.ws);
  assert(a === null, 'the same when the other holder has not published yet');
  const H = await mkBusiness('h', { slug: null });
  assert(await ivyAddressFor(H.ws) === null && await ivyAddressFor(null) === null, 'no name yet means no address, and nothing breaks');

  console.log('\n[4] new names: one name, one business');
  assert(await addressNameRefusal(bookOnly, A.ws) !== null && await addressNameRefusal(site, B.ws) !== null, 'a business cannot take a name another business holds, as a site name or a booking name');
  assert(await addressNameRefusal(site, A.ws) === null && await addressNameRefusal(`maple-book-${S}`, A.ws) === null, 'its own names are always fine');
  assert(/Ivy's own pages/.test(await addressNameRefusal('pricing', A.ws)) && await addressNameRefusal(`free-${S}`, A.ws) === null, 'Ivy\'s own page names are refused; a free name is fine');
  r = await call(websiteHandler, { method: 'PUT', userId: B.uid, body: { handle: `maple-book-${S}` } });
  assert(r.statusCode === 400 && /already taken/.test(r.body?.error || ''), `the website editor refuses another business's booking name as a site address (${r.statusCode})`);
  r = await call(websiteHandler, { method: 'PUT', userId: B.uid, body: { handle: 'support' } });
  assert(r.statusCode === 400 && /Ivy's own pages/.test(r.body?.error || ''), 'and refuses one of Ivy\'s own page names');
  r = await call(calendarHandler, { method: 'PATCH', userId: B.uid, body: { slug: site } });
  assert(r.statusCode === 400 && /already taken/.test(r.body?.error || ''), `booking settings refuse another business's site name (${r.statusCode})`);
  r = await call(calendarHandler, { method: 'PATCH', userId: B.uid, body: { slug: bookOnly } });
  assert(r.statusCode === 200, `saving settings with the name it already has is never refused (${r.statusCode})`);
  for (const f of ['api/_lib/firstWin.js', 'api/_lib/ivyTools.js', 'api/_lib/ivyWebsiteTools.js']) assert(/addressNameRefusal\(/.test(read(f)), `${f.split('/').pop()}: suggested and assistant-chosen names follow the same rule`);

  console.log('\n[5] the route');
  r = await call(addressHandler, { query: { name: site } });
  assert(r.statusCode === 302 && r.headers.location === `/site/${site}`, 'joinivy.ai/<name> sends the visitor on to the business\'s page');
  assert(/max-age=60/.test(r.headers['cache-control'] || ''), 'as a temporary redirect, so a name can move or the target can change');
  r = await call(addressHandler, { query: { name: bookOnly, json: '1' } });
  assert(r.statusCode === 200 && JSON.parse(r.body).found === true && JSON.parse(r.body).path === `/book/${bookOnly}`, 'the app can ask for the same answer as data');
  r = await call(addressHandler, { query: { name: `nobody-${S}`, json: '1' } });
  assert(JSON.parse(r.body).found === false && Object.keys(JSON.parse(r.body)).length === 1, 'an unknown name says only "not found"');
  r = await call(addressHandler, { query: { name: `nobody-${S}` } });
  assert((r.statusCode === 200 && /<html|<!doctype/i.test(String(r.body))) || (r.statusCode === 302 && r.headers.location === '/'), `an unknown name gets the normal app page (or, with no built app here, the home page): ${r.statusCode}`);
  r = await call(addressHandler, { query: { name: 'dashboard' } });
  assert(r.statusCode !== 500 && r.headers.location !== '/site/dashboard', 'one of Ivy\'s own pages is never treated as a business');
  r = await call(addressHandler, { query: { name: '../../etc/passwd' } });
  assert(r.statusCode !== 500, 'a malformed name cannot break it');
  r = await call(addressHandler, { query: {} });
  assert(r.statusCode !== 500, 'nor can no name at all');

  console.log('\n[6] the live routing rule and the app\'s fallback');
  const rule = vercel.rewrites.find((x) => x.destination === '/api/address/:name');
  const idx = vercel.rewrites.indexOf(rule); const catchAll = vercel.rewrites.findIndex((x) => x.destination === '/index.html');
  assert(!!rule && idx === catchAll - 1 && rule.has?.[0]?.value === 'www.joinivy.ai', 'vercel.json sends joinivy.ai/<name> to the route, last before the catch-all, and only on Ivy\'s own site (never on a connected domain)');
  const group = /^\/:name(\(.*\))$/.exec(rule.source)[1];
  const re = new RegExp(`^/${group}$`);
  const notExcluded = RESERVED_NAMES.filter((n) => re.test(`/${n}`));
  assert(notExcluded.length === 0, `no page of Ivy's own is sent through it${notExcluded.length ? ': ' + notExcluded.join(', ') : ''}`);
  assert(re.test('/maple-studio') && re.test('/a') && re.test(`/${site}`) && !re.test('/Maple') && !re.test('/a/b') && !re.test('/favicon.ico') && !re.test('/dashboard') && !re.test('/'), 'a business name is; a file, a deeper path or an app page is not');
  assert(re.test('/dashboards') && re.test('/pricing-studio'), 'a name that merely starts with a reserved word is still a business name');
  assert(vercel.functions['api/address/**/*.js']?.includeFiles === 'dist/index.html', 'the route is packaged with the app page it falls back to');
  const nf = read('src/features/marketing/NotFoundPage.jsx');
  assert(/api\.get\(`\/address\/\$\{encodeURIComponent\(name\)\}\?json=1`\)/.test(nf) && /window\.location\.replace\(r\.path\)/.test(nf) && /\^\\\/\(site\|book\)\\\/\[a-z0-9-\]\+\$/.test(nf) && /isPlatformHost\(window\.location\.host\)/.test(nf),
    'the app\'s "page not found" screen looks the name up too, and only ever moves to a site or booking page');
  const dist = read('scripts/_lib/serve-dist.mjs');
  assert(/":name\(regex\)"/.test(dist), 'the test server understands the same kind of rule');

  console.log('\n[7] what Ivy says about addresses');
  const marketing = ['src/features/marketing/site/SiteHome.jsx', 'src/features/marketing/site/SitePricing.jsx', 'src/features/marketing/site/SiteFeatures.jsx', 'src/features/marketing/site/SiteTour.jsx', 'src/features/marketing/IntegrationsPage.jsx',
    'src/features/marketing/verticalsData.js', 'src/features/billing/Paywall.jsx', 'src/lib/pricing.js', 'public/llms.txt', 'public/llms-full.txt', 'public/blog.html', 'public/blog/does-your-business-need-a-website.html', 'public/blog/ivy-vs-honeybook.html'].map(read).join('\n');
  assert(!/custom domain|own domain|yourname\.com|DNS verification/i.test(marketing), 'nothing on the site, the paywall or the blog offers connecting a domain any more');
  assert(/joinivy\.ai\/yourbusiness/.test(read('src/features/marketing/site/SiteHome.jsx')) && /Website builder \+ your own Ivy address/.test(read('src/features/marketing/site/SitePricing.jsx')) && /Your own website and booking page at joinivy\.ai\/yourbusiness/.test(read('src/features/billing/Paywall.jsx')),
    'they offer the business\'s own Ivy address instead');
  const band = read('src/features/marketing/site/IvyAddressBand.jsx');
  assert(/<IvyAddressBand\/>/.test(read('src/features/marketing/site/SiteHome.jsx')) && /Names are first come, first served/.test(band) && /would look like/.test(band) && !/available|is yours|claimed|reserved for you/i.test(band.replace(/\/\/.*$/gm, '')),
    'the home page lets a visitor preview their address, and promises nothing about availability');
  const { addressNameFrom } = await import('../src/features/marketing/site/IvyAddressBand.jsx').catch(() => ({}));
  if (addressNameFrom) assert(addressNameFrom("Maple & Vine Studio!") === 'maple-and-vine-studio' && addressNameFrom('  Café Río  ') === 'cafe-rio' && addressNameFrom('x'.repeat(60)).length === 40 && addressNameFrom('---') === '' && cleanAddressName(addressNameFrom('Río Yoga — Est. 2019')) !== null,
    'the preview turns a business name into the same kind of name the app accepts');
  const adv = read('src/features/website/AdvancedPanel.jsx');
  assert(/label: 'Address'/.test(adv) && /if \(!site\.customDomain\) \{/.test(adv) && /<IvyAddressPill name=\{site\.handle \|\| null\}\/>/.test(adv), 'in the website editor the Address tab shows the Ivy address; the old connect-a-domain form only remains for a site that already has one');
  assert(/isPublished && <IvyAddressCard/.test(read('src/features/calendar/ShareDrawer.jsx')) && /if \(!address\?\.name\) return null;/.test(read('src/components/IvyAddress.jsx')), 'the Share panel shows the short address only when the server says it leads to this business');
  assert(/ivyAddress = ctx\.owns\?\.id \? await ivyAddressFor\(ctx\.owns\.id\) : null/.test(read('api/me/index.js')), 'and the server works that out for the signed-in owner only');
  const ivy = read('api/_lib/ivy.js');
  assert(/joinivy\.ai\/<their name>/.test(ivy) && /Connecting a separate domain they own is not offered/.test(ivy) && !/enter your domain, follow DNS steps/.test(ivy), 'Ivy the assistant explains the address and says connecting a domain is not offered');
  for (const f of ['src/components/IvyAddress.jsx', 'src/features/marketing/site/IvyAddressBand.jsx']) assert(!/[–—]/.test(read(f).replace(/\/\/.*$/gm, '')), `${f.split('/').pop()}: no dashes in what people read`);
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const { uid, ws } of made) {
    await sql`DELETE FROM websites WHERE workspace_id = ${ws}`.catch(() => {});
    await sql`DELETE FROM workspaces WHERE id = ${ws}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
