// A connected domain serves the business that connected it, and nothing
// else: not another business's pages, and not the things a page does for
// another business (send a message, start a checkout, read its policy or
// its sitemap). Every public route that names a business is checked here.
//
// For each route, three calls:
//   on Ivy's own host, naming business B       -> answered as always
//   on A's connected domain, naming A itself   -> answered as on Ivy's host
//   on A's connected domain, naming B          -> not found
//
//   [1] routes that name a business by its booking address
//   [2] routes that name a business by its site address
//   [3] routes that name a business by one of its programs
//   [4] links sent by email (rebook), short addresses, shop pages
//   [5] a domain that was typed in but never verified holds nothing
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-connected-domain-routes.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { mintRebookToken } from '../api/_lib/rebook.js';
import contactHandler from '../api/calendar/public/contact.js';
import policyHandler from '../api/cancellation-policy/public.js';
import giftCheckHandler from '../api/gift-cards/check.js';
import giftCheckoutHandler from '../api/gift-cards/checkout.js';
import membershipCheckoutHandler from '../api/memberships/checkout.js';
import packageCheckoutHandler from '../api/packages/checkout.js';
import programCheckoutHandler from '../api/programs/checkout.js';
import couponCheckHandler from '../api/programs/coupon-check.js';
import programPublicHandler from '../api/programs/public/[id].js';
import siteCheckoutHandler from '../api/site/[handle]/checkout.js';
import productsHandler from '../api/site/[handle]/products.js';
import pvHandler from '../api/site/[handle]/pv.js';
import robotsHandler from '../api/site/[handle]/robots.txt.js';
import sitemapHandler from '../api/site/[handle]/sitemap.xml.js';
import formHandler from '../api/website/form-submission.js';
import addressHandler from '../api/address/[name].js';
import shopHandler from '../api/shop/[slug]/index.js';
import shopPvHandler from '../api/shop/[slug]/pv.js';
import rebookHandler from '../api/calendar/public/rebook.js';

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
const PLATFORM = 'www.joinivy.ai';
let ipN = 0;
async function call(handler, { method = 'GET', query = {}, body = {}, host = PLATFORM } = {}) {
  const req = { method, url: '/t', query, body,
    headers: { 'content-type': 'application/json', origin: `https://${host}`, host, 'x-forwarded-host': host,
      'x-forwarded-for': `198.51.${100 + (ipN >> 7) % 50}.${(ipN++ % 120) + 1}`, 'user-agent': 'Mozilla/5.0 test' } };
  const res = mkRes(); res.req = req;
  await handler(req, res);
  let parsed = res.body;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { /* text or html */ } }
  return { statusCode: res.statusCode, body: parsed, raw: res.body, headers: res.headers };
}
// The refusal a connected domain gives for somebody else's business.
const refused = (r) => r.statusCode === 404 && r.body && typeof r.body === 'object' && r.body.error === 'Not found';

const S = Date.now();
const users = [];
async function mkBiz(label) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`scd-${label}-${S}@example.com`}, 'x', ${label}, NOW()) RETURNING id`;
  users.push(u.rows[0].id);
  const w = await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${u.rows[0].id}, ${label}, 'active', NOW() + INTERVAL '30 days') RETURNING id`;
  const slug = `scd-${label}-${S}`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${w.rows[0].id}, ${label}, ${slug})
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${slug}, biz_name = ${label}`;
  const pages = [{ id: 'p1', slug: '', title: 'Home', sections: [{ id: 'h', type: 'hero', visible: true, data: { headline: `${label} home` } }] }];
  const site = await sql`INSERT INTO websites (workspace_id, handle, business_name, template, sections, pages, visibility, launched, published_at)
    VALUES (${w.rows[0].id}, ${slug}, ${label}, 'clean', '[]'::jsonb, ${JSON.stringify(pages)}::jsonb, 'public', TRUE, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET handle = ${slug}, pages = ${JSON.stringify(pages)}::jsonb, published_at = NOW() RETURNING id`;
  const prog = await sql`INSERT INTO programs (workspace_id, title, price_cents, status) VALUES (${w.rows[0].id}, ${`${label} course`}, 5000, 'published') RETURNING id`;
  return { userId: u.rows[0].id, wsId: w.rows[0].id, slug, siteId: site.rows[0].id, programId: prog.rows[0].id };
}

async function run() {
  await ensureSchemaApplied();
  const A = await mkBiz('alpha');
  const B = await mkBiz('bravo');
  const DOMAIN = `alpha-${S}.example.org`;
  await sql`UPDATE websites SET custom_domain = ${DOMAIN}, domain_status = 'verified' WHERE workspace_id = ${A.wsId}`;
  const person = { name: 'Vera Visitor', email: `visitor-${S}@example.com` };

  // One line per route: how to ask it about a given business.
  const byBooking = [
    ['a message through the contact form', contactHandler, (z) => ({ method: 'POST', query: { slug: z.slug }, body: { ...person, message: 'Hello there, do you have time on Friday?' } })],
    ['the cancellation policy (by booking address)', policyHandler, (z) => ({ query: { slug: z.slug } })],
    ['a gift card balance check', giftCheckHandler, (z) => ({ method: 'POST', body: { slug: z.slug, code: 'GIFT-0000-0000' } })],
    ['a gift card checkout', giftCheckoutHandler, (z) => ({ method: 'POST', body: { slug: z.slug, amountCents: 5000, senderName: person.name, senderEmail: person.email, recipientName: 'Rae', recipientEmail: `rae-${S}@example.com` } })],
    ['a membership checkout', membershipCheckoutHandler, (z) => ({ method: 'POST', body: { slug: z.slug, membershipId: '00000000-0000-4000-8000-000000000001', ...person } })],
    ['a package checkout', packageCheckoutHandler, (z) => ({ method: 'POST', body: { slug: z.slug, packageId: '00000000-0000-4000-8000-000000000002', ...person } })],
  ];
  const bySite = [
    ['the cancellation policy (by site address)', policyHandler, (z) => ({ query: { site: z.slug } })],
    ['a shop order', siteCheckoutHandler, (z) => ({ method: 'POST', query: { handle: z.slug }, body: { items: [{ id: '00000000-0000-4000-8000-000000000003', qty: 1 }], customer: person } })],
    ['the product list', productsHandler, (z) => ({ query: { handle: z.slug } })],
    ['a site form', formHandler, (z) => ({ method: 'POST', body: { handle: z.slug, formId: 'contact', payload: { name: person.name, email: person.email, message: 'Hi' } } })],
  ];
  const byProgram = [
    ['a program sales page', programPublicHandler, (z) => ({ query: { id: z.programId } })],
    ['a program checkout', programCheckoutHandler, (z) => ({ method: 'POST', body: { programId: z.programId, ...person } })],
    ['a program coupon check', couponCheckHandler, (z) => ({ method: 'POST', body: { programId: z.programId, code: 'NOPE' } })],
  ];
  async function three(list) {
    for (const [what, handler, ask] of list) {
      const onIvyB = await call(handler, ask(B));
      const onIvyA = await call(handler, ask(A));
      const ownA = await call(handler, { ...ask(A), host: DOMAIN });
      const otherB = await call(handler, { ...ask(B), host: DOMAIN });
      assert(!refused(onIvyB), `${what}: on Ivy's own host, any business is answered (${onIvyB.statusCode})`);
      assert(!refused(ownA) && ownA.statusCode === onIvyA.statusCode, `${what}: on its own domain, the business is answered as on Ivy's host (${ownA.statusCode} vs ${onIvyA.statusCode})`);
      assert(refused(otherB), `${what}: on that domain, another business is not found (${otherB.statusCode} ${JSON.stringify(otherB.body || '').slice(0, 70)})`);
    }
  }

  console.log('\n[1] named by booking address');
  const threadsBefore = (await sql`SELECT COUNT(*)::int AS n FROM clients WHERE workspace_id = ${B.wsId}`).rows[0].n;
  await three(byBooking);

  console.log('\n[2] named by site address');
  await three(bySite);
  // Page views: the count is silent either way, so look at what was stored.
  const views = async (z) => (await sql`SELECT COUNT(*)::int AS n FROM website_pageviews WHERE website_id = ${z.siteId}`).rows[0].n;
  await call(pvHandler, { method: 'POST', query: { handle: B.slug }, body: { slug: '' } });
  const bAfterIvy = await views(B);
  await call(pvHandler, { method: 'POST', query: { handle: B.slug }, body: { slug: '' }, host: DOMAIN });
  await call(pvHandler, { method: 'POST', query: { handle: A.slug }, body: { slug: '' }, host: DOMAIN });
  assert(bAfterIvy === 1 && await views(B) === 1, `page views: a view of B is counted on Ivy's host and not from A's domain (${bAfterIvy}, ${await views(B)})`);
  assert(await views(A) === 1, `page views: A's own views on its domain are counted (${await views(A)})`);
  // Crawler files.
  let r = await call(sitemapHandler, { query: { handle: B.slug } });
  assert(r.statusCode === 200 && String(r.raw).includes(`/site/${B.slug}`), `sitemap: on Ivy's host, B's is served (${r.statusCode})`);
  r = await call(sitemapHandler, { query: { handle: A.slug }, host: DOMAIN });
  assert(r.statusCode === 200 && String(r.raw).includes(`/site/${A.slug}`), `sitemap: on its own domain, A's is served (${r.statusCode})`);
  r = await call(sitemapHandler, { query: { handle: B.slug }, host: DOMAIN });
  assert(r.statusCode === 404 && !String(r.raw).includes(B.slug), `sitemap: on A's domain, B's is not found (${r.statusCode})`);
  r = await call(robotsHandler, { query: { handle: B.slug } });
  assert(r.statusCode === 200 && /Allow: \//.test(String(r.raw)), `robots: on Ivy's host, B's site may be crawled`);
  r = await call(robotsHandler, { query: { handle: A.slug }, host: DOMAIN });
  assert(/Allow: \//.test(String(r.raw)) && String(r.raw).includes(DOMAIN), `robots: on its own domain, A's site may be crawled`);
  r = await call(robotsHandler, { query: { handle: B.slug }, host: DOMAIN });
  assert(/Disallow: \//.test(String(r.raw)) && !/Sitemap:/.test(String(r.raw)), `robots: on A's domain, B's site is closed to crawlers and no sitemap is offered`);

  console.log('\n[3] named by a program');
  await three(byProgram);

  console.log('\n[4] emailed links, short addresses, shop pages');
  const client = (await sql`INSERT INTO clients (workspace_id, name, email) VALUES (${B.wsId}, 'Rita Rebook', ${`rita-${S}@example.com`}) RETURNING id`).rows[0];
  const svc = (await sql`INSERT INTO services (workspace_id, name, duration_minutes, price) VALUES (${B.wsId}, 'Cut', 30, 40) RETURNING id`).rows[0];
  const token = mintRebookToken({ workspaceId: B.wsId, clientId: client.id, serviceId: svc.id });
  const rbIvy = await call(rebookHandler, { query: { token, slug: B.slug } });
  const rbOther = await call(rebookHandler, { query: { token, slug: B.slug }, host: DOMAIN });
  assert(!refused(rbIvy), `a rebook link: opens on Ivy's host (${rbIvy.statusCode})`);
  assert(refused(rbOther), `a rebook link: B's link does not open on A's domain (${rbOther.statusCode})`);

  r = await call(addressHandler, { query: { name: B.slug, json: '1' } });
  assert(r.statusCode === 200 && r.body?.found === true, `a short address: on Ivy's host, B's name leads to B (${JSON.stringify(r.body)})`);
  r = await call(addressHandler, { query: { name: B.slug, json: '1' }, host: DOMAIN });
  assert(r.statusCode === 200 && r.body?.found === false, `a short address: on A's domain, B's name leads nowhere (${JSON.stringify(r.body)})`);
  r = await call(addressHandler, { query: { name: A.slug, json: '1' }, host: DOMAIN });
  assert(r.statusCode === 200 && r.body?.found === true, `a short address: on A's domain, A's own name still works`);

  const shopSlug = `scd-shop-${S}`;
  const shop = (await sql`INSERT INTO shops (owner_workspace_id, slug, name, status, published_at) VALUES (${B.wsId}, ${shopSlug}, 'Bravo Collective', 'published', NOW()) RETURNING id`).rows[0];
  r = await call(shopHandler, { query: { slug: shopSlug } });
  assert(r.statusCode === 200 && /Bravo Collective/.test(String(r.raw)), `a shop page: shown on Ivy's host (${r.statusCode})`);
  r = await call(shopHandler, { query: { slug: shopSlug }, host: DOMAIN });
  assert(r.statusCode === 404 && !/Bravo Collective/.test(String(r.raw)), `a shop page: not shown under a business's connected domain (${r.statusCode})`);
  const shopViews = async () => (await sql`SELECT COALESCE(SUM(views), 0)::int AS n FROM shop_page_views WHERE shop_id = ${shop.id}`.catch(() => ({ rows: [{ n: -1 }] }))).rows[0].n;
  const v0 = await shopViews();
  r = await call(shopPvHandler, { method: 'POST', query: { slug: shopSlug }, host: DOMAIN });
  assert(r.body?.counted === false && await shopViews() === v0, `a shop page view from a connected domain is not counted`);

  console.log('\n[5] an unverified domain holds nothing');
  const CLAIMED = `claimed-${S}.example.org`;
  await sql`UPDATE websites SET custom_domain = ${CLAIMED}, domain_status = 'pending' WHERE workspace_id = ${B.wsId}`;
  r = await call(productsHandler, { query: { handle: B.slug }, host: CLAIMED });
  assert(refused(r), `a domain B typed in but never verified does not serve B (${r.statusCode})`);
  r = await call(productsHandler, { query: { handle: A.slug }, host: `www.${DOMAIN}` });
  assert(!refused(r), `the www form of a verified domain serves its business (${r.statusCode})`);

  // Nothing was written to B from A's domain along the way.
  const threadsAfter = (await sql`SELECT COUNT(*)::int AS n FROM clients WHERE workspace_id = ${B.wsId} AND email = ${person.email}`).rows[0].n;
  assert(threadsAfter <= 1 && threadsBefore === 0, `B gained at most the one contact made on Ivy's own host (${threadsAfter})`);
}

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(async () => {
  try {
    for (const id of users) {
      await sql`DELETE FROM workspaces WHERE owner_id = ${id}`.catch(() => {});
      await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
    }
    await sql`DELETE FROM rate_limits WHERE key LIKE 'contact:%' OR key LIKE 'form:%' OR key LIKE 'address:%' OR key LIKE 'shop%' OR key LIKE 'pv:%'`.catch(() => {});
  } catch { /* cleanup is best effort */ }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
