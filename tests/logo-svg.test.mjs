// Logos are no longer stored as SVG.
//
// An SVG can carry script. Shown as a logo inside a page it is harmless,
// but the stored file has its own public address, and a browser opening
// that address runs the script. The logo upload was the one place that
// accepted SVG. Now the server refuses it, and the app draws an SVG the
// owner picks to a PNG in their own browser before uploading
// (src/lib/logoFile.js), so picking an SVG logo still works.
//
//   [1] the server: no upload permission for an SVG, anywhere
//   [2] choosing what to upload: SVGs are drawn, everything else is untouched
//   [3] a real browser: an SVG full of script becomes a plain PNG, and
//       none of the script runs
//   [4] the three logo pickers use it, and old SVG logos are reported
//
// Run: node --import ./tests/bootstrap.mjs ./tests/logo-svg.test.mjs
process.env.BLOB_READ_WRITE_TOKEN ||= 'vercel_blob_rw_teststore0000000_testsecret000000000000000000';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import logoToken from '../api/account/branding-logo-token.js';
import { isSvgFile, drawSize, pngName, prepareLogoFile, LOGO_SVG_ERROR } from '../src/lib/logoFile.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}

await ensureSchemaApplied();
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
  VALUES (${`logo-svg-${S}@example.com`}, 'x', 'Logo Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
  VALUES (${uid}, 'Logo Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;

console.log('\n[1] the server');
const res = mkRes();
await logoToken({ method: 'POST', url: '/api/account/branding-logo-token', query: {},
  body: { type: 'blob.generate-client-token', payload: { pathname: `ws/${wid}/logo.png`, callbackUrl: 'https://www.joinivy.ai/api/x', clientPayload: null, multipart: false } },
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie: `ivy_session=${signSession(uid)}` }, on() {} }, res);
const enc = String(res.body?.clientToken || '').split('_')[4] || '';
const permission = enc ? JSON.parse(Buffer.from(Buffer.from(enc, 'base64').toString().split('.')[1], 'base64').toString()) : {};
assert(res.statusCode === 200 && Array.isArray(permission.allowedContentTypes), 'the logo route still gives upload permission');
assert(!permission.allowedContentTypes?.some((t) => /svg/i.test(t)), 'the permission it gives does not cover SVG');
assert(['image/png', 'image/jpeg', 'image/webp'].every((t) => permission.allowedContentTypes?.includes(t)) && permission.allowedContentTypes.length === 3, 'PNG, JPG and WebP are still accepted');
const walk = (dir) => fs.readdirSync(dir).flatMap((f) => { const p = path.join(dir, f); return fs.statSync(p).isDirectory() ? walk(p) : (/\.jsx?$/.test(p) ? [p] : []); });
const tokenRoutes = walk(path.join(ROOT, 'api')).filter((p) => /from '@vercel\/blob\/client'/.test(fs.readFileSync(p, 'utf8')));
const allowSvg = tokenRoutes.filter((p) => /['"]image\/svg\+xml['"]/.test(fs.readFileSync(p, 'utf8'))).map((p) => path.relative(ROOT, p));
assert(tokenRoutes.length >= 8 && allowSvg.length === 0, `none of the ${tokenRoutes.length} upload routes lists SVG as an accepted type${allowSvg.length ? ` (found in ${allowSvg.join(', ')})` : ''}`);

console.log('\n[2] choosing what to upload');
assert(isSvgFile({ type: 'image/svg+xml', name: 'a' }) && isSvgFile({ type: '', name: 'Logo.SVG' }) && isSvgFile({ type: 'IMAGE/SVG+XML', name: 'x.png' }) && isSvgFile({ type: 'application/octet-stream', name: 'logo.svgz' }), 'an SVG is recognised by its type or its name');
assert(!isSvgFile({ type: 'image/png', name: 'logo.png' }) && !isSvgFile({ type: 'image/jpeg', name: 'my.svg.jpg' }) && !isSvgFile(null), 'other pictures are not');
assert(JSON.stringify(drawSize(200, 100)) === '{"width":1024,"height":512}' && JSON.stringify(drawSize(50, 400)) === '{"width":128,"height":1024}' && JSON.stringify(drawSize(4000, 4000)) === '{"width":1024,"height":1024}', 'the drawing keeps the proportions, longest side 1024');
assert(JSON.stringify(drawSize(0, 0)) === '{"width":1024,"height":1024}' && drawSize(100000, 1).height === 1, 'an SVG with no size of its own, or an extreme one, still gets a usable size');
assert(pngName('My Logo.svg') === 'My Logo.png' && pngName('mark.SVG') === 'mark.png' && pngName('') === 'logo.png' && pngName('.svg') === 'logo.png', 'the file is renamed to .png');
const png = { type: 'image/png', name: 'logo.png', size: 10 };
const never = { load: () => { throw new Error('must not be called'); }, draw: () => { throw new Error('must not be called'); }, file: () => { throw new Error('must not be called'); } };
assert((await prepareLogoFile(png, never)) === png, 'a PNG is uploaded as it is, untouched');
const steps = [];
const deps = {
  load: async (f) => { steps.push(['load', f.name]); return { naturalWidth: 300, naturalHeight: 100 }; },
  draw: async (img, size) => { steps.push(['draw', size.width, size.height]); return { size: 1234 }; },
  file: (blob, name) => ({ blob, name, type: 'image/png' }),
};
const out = await prepareLogoFile({ type: 'image/svg+xml', name: 'brand.svg' }, deps);
assert(out.name === 'brand.png' && out.type === 'image/png' && JSON.stringify(steps) === '[["load","brand.svg"],["draw",1024,341]]', 'an SVG is loaded, drawn at its proportions and handed on as a PNG');
const failing = async (d) => { try { await prepareLogoFile({ type: 'image/svg+xml', name: 'x.svg' }, { ...deps, ...d }); return null; } catch (e) { return e.message; } };
assert((await failing({ load: async () => { throw new Error('broken'); } })) === LOGO_SVG_ERROR
  && (await failing({ draw: async () => { throw new Error('tainted'); } })) === LOGO_SVG_ERROR
  && (await failing({ draw: async () => ({ size: 0 }) })) === LOGO_SVG_ERROR, 'an SVG that cannot be read or drawn gives one clear message');
assert(/PNG or JPG/.test(LOGO_SVG_ERROR) && !/[\u2013\u2014]/.test(LOGO_SVG_ERROR), 'the message says what to do instead');

console.log('\n[3] a real browser');
process.env.PLAYWRIGHT_BROWSERS_PATH ||= '0';
let browser = null;
try {
  const { chromium } = await import('playwright-core');
  const executablePath = process.env.PRERENDER_CHROMIUM || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
} catch (e) {
  if (process.env.CI) assert(false, `a browser is available in CI (${String(e.message).split('\n')[0]})`);
  else console.log('  (no browser on this machine: skipped here, required in CI)');
}
if (browser) {
  const hits = [];
  const server = http.createServer((req, rs) => {
    hits.push(req.url);
    if (req.url === '/logoFile.js') { rs.setHeader('content-type', 'text/javascript'); return rs.end(read('src/lib/logoFile.js')); }
    if (req.url === '/') { rs.setHeader('content-type', 'text/html'); return rs.end('<!doctype html><title>logo test</title>'); }
    rs.statusCode = 404; return rs.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await browser.newPage();
  await page.goto(`${base}/`);
  const got = await page.evaluate(async () => {
    const { prepareLogoFile } = await import('/logoFile.js');
    // Script three ways, and a picture fetched from elsewhere.
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" onload="window.__ran = 'onload'">
      <script>window.__ran = 'script'; fetch('/stolen')</script>
      <image href="/outside.png" width="10" height="10"/>
      <a href="javascript:window.__ran = 'link'"><rect width="200" height="100" fill="#0a7f5a"/></a>
      <circle cx="100" cy="50" r="30" fill="#ffffff"/></svg>`;
    const pixels = async (file) => {
      const bmp = await createImageBitmap(file);
      const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
      const x = c.getContext('2d'); x.drawImage(bmp, 0, 0);
      return { w: bmp.width, h: bmp.height, corner: [...x.getImageData(5, 5, 1, 1).data].join(','), centre: [...x.getImageData(bmp.width / 2, bmp.height / 2, 1, 1).data].join(',') };
    };
    const f = await prepareLogoFile(new File([hostile], 'My Logo.svg', { type: 'image/svg+xml' }));
    const bytes = new Uint8Array(await f.arrayBuffer());
    const text = new TextDecoder('latin1').decode(bytes);
    const untyped = await prepareLogoFile(new File(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 10"><rect width="30" height="10" fill="red"/></svg>'], 'wide.svg', { type: '' }));
    const realPng = new File([bytes], 'x.png', { type: 'image/png' });
    let broken = null;
    try { await prepareLogoFile(new File(['this is not an svg'], 'broken.svg', { type: 'image/svg+xml' })); } catch (e) { broken = e.message; }
    return {
      name: f.name, type: f.type, magic: [...bytes.slice(0, 8)].join(','), ...(await pixels(f)),
      leftovers: /script|onload|javascript|<svg/i.test(text), ran: window.__ran || null,
      untyped: { name: untyped.name, type: untyped.type, ...(await pixels(untyped)) },
      passthrough: (await prepareLogoFile(realPng)) === realPng, broken,
    };
  });
  assert(got.name === 'My Logo.png' && got.type === 'image/png' && got.magic === '137,80,78,71,13,10,26,10', 'an SVG becomes a real PNG file');
  assert(got.w === 1024 && got.h === 512 && got.corner === '10,127,90,255' && got.centre === '255,255,255,255', 'which is a picture of the logo: right shape, right colours');
  assert(got.ran === null, 'none of the script in the SVG ran');
  assert(!hits.includes('/stolen') && !hits.includes('/outside.png'), 'and nothing it pointed to was fetched');
  assert(got.leftovers === false, 'the PNG carries no script or SVG text');
  assert(got.untyped.name === 'wide.png' && got.untyped.type === 'image/png' && got.untyped.w === 1024 && got.untyped.h === 341 && got.untyped.centre === '255,0,0,255', 'an .svg handed over with no type, and no size of its own, is drawn too');
  assert(got.passthrough === true, 'a PNG goes through untouched');
  assert(got.broken === LOGO_SVG_ERROR, 'a broken SVG gives the clear message');
  await browser.close();
  server.close();
}

console.log('\n[4] where it is used');
for (const f of ['src/features/finance/InvoiceDesignModal.jsx', 'src/features/account/AccountPage.jsx', 'src/features/onboarding/OnboardingPage.jsx']) {
  const t = read(f);
  assert(/const logo = await prepareLogoFile\(file\);/.test(t) && /contentType: logo\.type/.test(t) && !/contentType: file\.type,?\s*\}\);\s*\n[^\n]*logoUrl/.test(t), `${f.split('/').pop()} prepares the logo before uploading it`);
}
const uploads = walk(path.join(ROOT, 'src')).filter((p) => /handleUploadUrl: '\/api\/account\/branding-logo-token'/.test(fs.readFileSync(p, 'utf8')));
const unprepared = uploads.filter((p) => !/prepareLogoFile/.test(fs.readFileSync(p, 'utf8'))).map((p) => path.relative(ROOT, p));
assert(uploads.length === 3 && unprepared.length === 0, `every screen that uploads a logo does so${unprepared.length ? ` (not: ${unprepared.join(', ')})` : ''}`);
// Logos stored as SVG before this change are counted on the admin
// readiness screen, with what to do about them.
const readiness = read('api/admin/prod-readiness.js');
assert(/'svg_logos'/.test(readiness) && /brand_logo_url ~\* /.test(readiness), 'the readiness screen reports logos stored as SVG before the change');
await sql`INSERT INTO calendar_settings (workspace_id, brand_logo_url) VALUES (${wid}, 'https://store.example/ws/x/Old-Logo.SVG')
  ON CONFLICT (workspace_id) DO UPDATE SET brand_logo_url = EXCLUDED.brand_logo_url`;
const count = async () => (await sql`SELECT COUNT(*)::int AS n FROM calendar_settings WHERE workspace_id = ${wid} AND brand_logo_url ~* '\\.svgz?($|[?#])'`).rows[0].n;
assert((await count()) === 1, 'its query finds a logo whose address ends in .svg');
await sql`UPDATE calendar_settings SET brand_logo_url = 'https://store.example/ws/x/logo.svg?download=1' WHERE workspace_id = ${wid}`;
assert((await count()) === 1, 'also with something after the name');
await sql`UPDATE calendar_settings SET brand_logo_url = 'https://store.example/ws/x/my.svg.studio-logo.png' WHERE workspace_id = ${wid}`;
assert((await count()) === 0, 'and does not count a PNG');

await sql`DELETE FROM users WHERE id = ${uid}`;
console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
