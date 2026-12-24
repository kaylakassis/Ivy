// A custom domain belongs to the business that proves it controls it.
//
// Before: typing a domain into the editor reserved it. Nobody else could
// connect it, verified or not, so anyone could lock a business out of its
// own domain. And "verified" only meant the domain pointed at Ivy's shared
// address, which says nothing about WHICH business it belongs to: if the
// real owner pointed their domain at Ivy while someone else held the
// claim, that someone's site was served on it.
//
// Now a claim holds nothing, and a site is verified only when the domain's
// DNS carries that site's own token in a TXT record.
//
//   [1] a claim does not lock anyone out
//   [2] pointing at Ivy is not enough: the squatter cannot verify
//   [3] the business that publishes its token is verified and served;
//       after that the domain is taken
//   [4] another site's token, or a wrong one, proves nothing
//   [5] a site verified before this change keeps its domain
//   [6] saving unrelated edits never fails over a domain already stored
//   [7] the database: one verified holder per domain; every site has a token
//   [8] changing the domain starts over
//
// Run: node --import ./tests/bootstrap.mjs ./tests/domain-proof.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';
delete process.env.VERCEL_TOKEN;
delete process.env.VERCEL_PROJECT_ID;
import fs from 'node:fs';
import dns from 'node:dns/promises';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import websiteHandler from '../api/website/index.js';
import verifyDomainHandler from '../api/website/verify-domain.js';
import { loadPublicSite } from '../api/_lib/publicSite.js';
import { domainProofRecord, domainHeldByOtherWorkspace } from '../api/_lib/customDomains.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

// The DNS this test controls.
const CNAME = new Map();   // host -> [targets]
const TXT = new Map();     // host -> [[chunk, ...], ...]
const notFound = (h) => Object.assign(new Error(`queryCname ENOTFOUND ${h}`), { code: 'ENOTFOUND' });
dns.resolveCname = async (h) => { if (!CNAME.has(h)) throw notFound(h); return CNAME.get(h); };
dns.resolveTxt = async (h) => { if (!TXT.has(h)) throw notFound(h); return TXT.get(h); };
const TARGET = process.env.WEBSITE_CNAME_TARGET || 'cname.joinivy.ai';

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const HOST = 'www.joinivy.ai';
let ipN = 1;
const req = ({ method = 'GET', cookie, query = {}, body = {} } = {}) => ({
  method, url: '/api/website', query, body,
  headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': `198.18.33.${(ipN++ % 250) + 1}`, ...(cookie ? { cookie } : {}) },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

const made = { users: [], workspaces: [] };
async function mkBiz(label, site = {}) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`dp-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  made.users.push(u); made.workspaces.push(wid);
  await sql`INSERT INTO websites (workspace_id, handle, business_name, template, sections, pages, visibility, published_at, custom_domain, domain_status)
    VALUES (${wid}, ${`dp${label}${S}`.toLowerCase()}, ${`${label} Studio`}, 'clean', '[]'::jsonb, '[]'::jsonb, 'public', NOW(), ${site.domain || null}, ${site.status || null})`;
  const cookie = `ivy_session=${signSession(u)}`;
  return {
    wid, cookie, label,
    put: (body) => call(websiteHandler, req({ method: 'PUT', cookie, body })),
    get: () => call(websiteHandler, req({ method: 'GET', cookie })),
    verify: () => call(verifyDomainHandler, req({ method: 'POST', cookie })),
    row: async () => (await sql`SELECT custom_domain, domain_status, domain_verify_token FROM websites WHERE workspace_id = ${wid}`).rows[0],
  };
}
const servedOn = async (host) => { const r = await loadPublicSite({ host, slug: '' }); return r?.workspaceId || null; };

async function run() {
  await ensureSchemaApplied();
  const domain = `www.victim-${S}.com`;
  const squatter = await mkBiz('squatter');
  const owner = await mkBiz('owner');

  console.log('\n[1] a claim does not lock anyone out');
  let r = await squatter.put({ customDomain: domain });
  assert(r.statusCode === 200 && (await squatter.row()).custom_domain === domain, 'someone types a domain that is not theirs: it is stored as a claim');
  assert((await squatter.row()).domain_status === null, 'unverified');
  assert((await domainHeldByOtherWorkspace(domain, owner.wid)) === false, 'an unverified claim does not count as "taken"');
  r = await owner.put({ customDomain: domain });
  assert(r.statusCode === 200 && (await owner.row()).custom_domain === domain, `the domain's real owner can still enter it (${r.statusCode} ${r.body?.error || ''})`);
  assert(r.body?.website?.domainProof && r.body.website.domainProof.type === 'TXT'
    && r.body.website.domainProof.name === `_ivy-verify.${domain}`
    && r.body.website.domainProof.value === `ivy-site-verification=${(await owner.row()).domain_verify_token}`, 'and is shown the record to add, carrying their own token');
  assert((await squatter.row()).domain_verify_token !== (await owner.row()).domain_verify_token, 'each site has its own token');
  assert((await servedOn(domain)) === null, 'nobody is served on the domain yet');

  console.log('\n[2] pointing at Ivy is not enough');
  // The real owner points their domain at Ivy (step one of setting up).
  CNAME.set(domain, [`${TARGET}.`]);
  r = await squatter.verify();
  assert(r.statusCode === 200 && r.body.status === 'dns_pending' && r.body.proved === false, `the squatter presses Verify: not verified (${r.statusCode} ${r.body?.status})`);
  assert(/TXT record/.test(r.body.detail || '') && r.body.detail.includes(`_ivy-verify.${domain}`), 'and is told which record is missing');
  assert(!/[—–]/.test(r.body.detail || ''), 'no em or en dash in the message');
  assert((await squatter.row()).domain_status === 'dns_pending', 'stored as waiting');
  assert((await servedOn(domain)) === null, 'the squatter\'s site is NOT served on the domain');
  r = await owner.verify();
  assert(r.body.status === 'dns_pending' && (await servedOn(domain)) === null, 'the owner without the record is not verified either');

  console.log('\n[3] the business that publishes its token');
  const proof = domainProofRecord(domain, (await owner.row()).domain_verify_token);
  TXT.set(proof.name, [['some-other-record=1'], [proof.value]]);
  r = await owner.verify();
  assert(r.statusCode === 200 && r.body.status === 'verified' && r.body.proved === true, `verified (${r.statusCode} ${r.body?.status} ${r.body?.detail || ''})`);
  assert((await owner.row()).domain_status === 'verified' && (await servedOn(domain)) === owner.wid, 'and served on the domain');
  assert((await servedOn(domain.replace(/^www\./, ''))) === owner.wid, 'on the bare form too');
  assert((await domainHeldByOtherWorkspace(domain, squatter.wid)) === true, 'now the domain is taken');
  r = await squatter.verify();
  assert(r.statusCode === 400 && /already connected to another site/.test(r.body?.error || ''), `the squatter's Verify is refused (${r.statusCode})`);
  assert((await servedOn(domain)) === owner.wid, 'and the owner keeps the domain');
  const third = await mkBiz('third');
  r = await third.put({ customDomain: domain });
  assert(r.statusCode === 400 && /already connected/.test(r.body?.error || ''), 'a new claim on a verified domain is refused');
  r = await third.put({ customDomain: domain.replace(/^www\./, '') });
  assert(r.statusCode === 400, 'in its bare form too');
  // The same TXT read in chunks, as long values arrive.
  const d2 = `shop-${S}.example.org`;
  const chunky = await mkBiz('chunky');
  await chunky.put({ customDomain: d2 });
  CNAME.set(d2, [TARGET]);
  const p2 = domainProofRecord(d2, (await chunky.row()).domain_verify_token);
  TXT.set(p2.name, [[p2.value.slice(0, 20), p2.value.slice(20)]]);
  r = await chunky.verify();
  assert(r.body.status === 'verified', 'a value that arrives in pieces is read whole');

  console.log('\n[4] another site\'s token, or a wrong one');
  const d3 = `www.other-${S}.net`;
  const mallory = await mkBiz('mallory');
  await mallory.put({ customDomain: d3 });
  CNAME.set(d3, [TARGET]);
  TXT.set(`_ivy-verify.${d3}`, [[`ivy-site-verification=${(await owner.row()).domain_verify_token}`]]);
  r = await mallory.verify();
  assert(r.body.status === 'dns_pending' && (await servedOn(d3)) === null, 'a record carrying a different site\'s token does not verify this one');
  TXT.set(`_ivy-verify.${d3}`, [[`ivy-site-verification=${(await mallory.row()).domain_verify_token}x`]]);
  r = await mallory.verify();
  assert(r.body.status === 'dns_pending', 'nor does a near miss');
  TXT.set(d3, [[`ivy-site-verification=${(await mallory.row()).domain_verify_token}`]]);
  TXT.delete(`_ivy-verify.${d3}`);
  r = await mallory.verify();
  assert(r.body.status === 'dns_pending', 'nor the right value on the wrong name');
  CNAME.delete(d3);
  TXT.set(`_ivy-verify.${d3}`, [[`ivy-site-verification=${(await mallory.row()).domain_verify_token}`]]);
  r = await mallory.verify();
  assert(r.body.status === 'unverified' && r.body.proved === true && (await servedOn(d3)) === null, 'the token alone, with the domain not pointed at Ivy, is not verified either');
  CNAME.set(d3, ['somewhere.else.example']);
  r = await mallory.verify();
  assert(r.body.status === 'dns_pending' && /expected/.test(r.body.detail || ''), 'pointing somewhere else says so, as before');
  CNAME.set(d3, [TARGET]);
  r = await mallory.verify();
  assert(r.body.status === 'verified' && (await servedOn(d3)) === mallory.wid, 'both records in place: verified');

  console.log('\n[5] a site verified before this change');
  const d4 = `old-${S}.example.com`;
  const legacy = await mkBiz('legacy', { domain: d4, status: 'verified' });
  CNAME.set(d4, [TARGET]);
  r = await legacy.verify();
  assert(r.body.status === 'verified' && r.body.proved === false && (await servedOn(d4)) === legacy.wid, 'keeps its domain when checked again, with no new record');
  CNAME.delete(d4);
  r = await legacy.verify();
  assert(r.body.status === 'unverified' && (await servedOn(d4)) === null, 'unless the domain no longer points at Ivy (as before)');
  CNAME.set(d4, [TARGET]);
  r = await legacy.verify();
  assert(r.body.status === 'dns_pending', 'after which it needs the record like everyone else');

  console.log('\n[6] saving unrelated edits');
  // The squatter's stored claim is on a domain the owner has since verified.
  r = await squatter.put({ customDomain: domain, businessName: 'Renamed Studio' });
  assert(r.statusCode === 200 && r.body.website.businessName === 'Renamed Studio', `a save that leaves the stored domain as it is goes through (${r.statusCode} ${r.body?.error || ''})`);
  assert((await squatter.row()).domain_status !== 'verified' && (await servedOn(domain)) === owner.wid, 'it changes nothing about who holds the domain');
  r = await squatter.put({ customDomain: d3 });
  assert(r.statusCode === 400, 'moving the claim to another verified domain is refused');
  r = await squatter.put({ customDomain: 'www.joinivy.ai' });
  assert(r.statusCode === 400, 'Ivy\'s own host is still refused');
  r = await squatter.put({ customDomain: '' });
  assert(r.statusCode === 200 && (await squatter.row()).custom_domain === null, 'the claim can be cleared');
  r = await squatter.get();
  assert(r.statusCode === 200 && r.body.website.domainProof === null, 'no domain, no record to show');

  console.log('\n[7] the database');
  let dup = null;
  try { await sql`UPDATE websites SET custom_domain = ${domain}, domain_status = 'verified' WHERE workspace_id = ${third.wid}`; } catch (e) { dup = e; }
  assert(dup && /idx_websites_verified_domain_unique/.test(dup.message), 'a second verified holder of one domain is refused by the database');
  let claimErr = null;
  try { await sql`UPDATE websites SET custom_domain = ${domain}, domain_status = NULL WHERE workspace_id = ${third.wid}`; } catch (e) { claimErr = e; }
  assert(claimErr === null, 'a second unverified claim is not');
  await sql`UPDATE websites SET custom_domain = NULL WHERE workspace_id = ${third.wid}`;
  const tokens = (await sql`SELECT domain_verify_token FROM websites WHERE workspace_id = ANY(${made.workspaces})`).rows.map((x) => x.domain_verify_token);
  assert(tokens.length >= 6 && tokens.every((t) => /^[0-9a-f]{32}$/.test(t)) && new Set(tokens).size === tokens.length, 'every site has its own 32 character token');
  assert((await sql`SELECT COUNT(*)::int AS n FROM websites WHERE domain_verify_token IS NULL`).rows[0].n === 0, 'no site is without one');
  assert((await sql`SELECT 1 FROM pg_indexes WHERE indexname = 'idx_websites_custom_domain_unique'`).rows.length === 0, 'the old index that made a claim a lock is gone');

  console.log('\n[8] changing the domain starts over');
  r = await owner.put({ customDomain: `new-${S}.example.com` });
  assert(r.statusCode === 200 && (await owner.row()).domain_status === null && (await servedOn(domain)) === null, 'the old domain is released');
  r = await owner.put({ customDomain: domain });
  assert((await owner.row()).domain_status === null, 'coming back to it is unverified again');
  TXT.delete(proof.name);
  r = await owner.verify();
  assert(r.body.status === 'dns_pending', 'and needs the record again');
  TXT.set(proof.name, [[proof.value]]);
  r = await owner.verify();
  assert(r.body.status === 'verified' && (await servedOn(domain)) === owner.wid, 'which the same token still satisfies');

  console.log('\n[9] source');
  const panel = fs.readFileSync(new URL('../src/features/website/AdvancedPanel.jsx', import.meta.url), 'utf8');
  assert(/site\.domainProof && status !== 'verified'/.test(panel) && /site\.domainProof\.name/.test(panel) && /site\.domainProof\.value/.test(panel), 'the editor shows the record until the domain is verified');
  const copy = panel.slice(panel.indexOf('data-domain-proof'), panel.indexOf('data-domain-proof') + 500);
  assert(!/[—–]/.test(copy), 'no em or en dash in its wording');

  await sql`DELETE FROM workspaces WHERE id = ANY(${made.workspaces})`;
  await sql`DELETE FROM users WHERE id = ANY(${made.users})`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
