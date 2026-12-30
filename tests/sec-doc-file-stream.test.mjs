// GET /api/documents/file?t=<token> used to answer a public-store file
// with a redirect to its permanent storage address. Whoever once followed
// the link (or saw it in history, a proxy log, a forwarded message) kept
// an address that never expires, for a document whose own link lasts a
// day. The bytes now come through the endpoint itself.
//   [1] a file is served as bytes: no redirect, no storage address anywhere
//   [2] byte ranges and HEAD work (a viewer can read a large PDF in parts)
//   [3] the signed copy is served the same way
//   [4] refusals are unchanged: bad or expired link, missing file, a file
//       that is not in this app's own storage
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-doc-file-stream.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signDocFileToken } from '../api/_lib/docFiles.js';
import fileHandler from '../api/documents/file.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_docstream1_0123456789abcdef';
const HOST = 'docstream1.public.blob.vercel-storage.com';
const BLOBS = new Map();
const asked = [];
// Stand-in for storage: real Response objects, with byte ranges.
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (!s.includes('.blob.vercel-storage.com/')) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  const headers = new Headers(init.headers || {});
  asked.push({ url: s, method: init.method || 'GET', range: headers.get('range') });
  const buf = BLOBS.get(s.split('?')[0]);
  if (!buf) return new Response('missing', { status: 404 });
  const base = { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', 'x-storage-url': s };
  const m = /^bytes=(\d*)-(\d*)$/.exec(headers.get('range') || '');
  if (m) {
    const start = m[1] === '' ? buf.length - Number(m[2]) : Number(m[1]);
    const end = m[1] === '' || m[2] === '' ? buf.length - 1 : Math.min(Number(m[2]), buf.length - 1);
    const part = buf.subarray(start, end + 1);
    return new Response(init.method === 'HEAD' ? null : part, { status: 206,
      headers: { ...base, 'content-length': String(part.length), 'content-range': `bytes ${start}-${end}/${buf.length}` } });
  }
  return new Response(init.method === 'HEAD' ? null : buf, { status: 200, headers: { ...base, 'content-length': String(buf.length) } });
};

function mockRes() {
  return { statusCode: 200, headers: {}, chunks: [], body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    write(c) { this.chunks.push(Buffer.from(c)); return true; },
    end(s) { if (s !== undefined) this.chunks.push(Buffer.from(s)); return this; },
    bytes() { return Buffer.concat(this.chunks); } };
}
let ipN = 0;
async function get(t, { method = 'GET', range } = {}) {
  const r = mockRes();
  await fileHandler({ method, url: '/api/documents/file', query: { t },
    headers: { host: 'localhost:3000', 'x-forwarded-for': `198.18.11.${(ipN++ % 200) + 10}`, ...(range ? { range } : {}) } }, r);
  return r;
}
const S = Date.now();
const users = [];

async function run() {
  await ensureSchemaApplied();
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`docstream-${S}@example.com`}, 'x', 'Kay', NOW()) RETURNING id`).rows[0];
  users.push(u.id);
  const ws = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.id}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const source = Buffer.from('%PDF-1.7\n' + 'source bytes 0123456789 '.repeat(4000));
  const signed = Buffer.from('%PDF-1.7\n' + 'signed copy bytes '.repeat(3000));
  const srcUrl = `https://${HOST}/ws/${ws}/documents/agreement-${S}.pdf`;
  const finUrl = `https://${HOST}/ws/${ws}/documents/agreement-${S}-signed-ab12cd.pdf`;
  BLOBS.set(srcUrl, source); BLOBS.set(finUrl, signed);
  const mkDoc = async (fileUrl, extra = {}) => (await sql`
    INSERT INTO documents (workspace_id, name, kind, file_url, status, final_pdf_url, final_pdf_private)
    VALUES (${ws}, 'Service Agreement 2026', 'pdf', ${fileUrl}, ${extra.status || 'sent'}, ${extra.finalUrl || null}, FALSE) RETURNING id`).rows[0].id;
  const doc = await mkDoc(srcUrl, { status: 'completed', finalUrl: finUrl });
  const leaks = (r) => JSON.stringify(r.headers).includes('blob.vercel-storage') || JSON.stringify(r.headers).includes(HOST);

  console.log('\n[1] the file comes through the link itself');
  const t = signDocFileToken(doc, 'source');
  let r = await get(t);
  assert(r.statusCode === 200, `answers 200, not a redirect (${r.statusCode})`);
  assert(!r.headers.location && !leaks(r), 'no storage address in any response header');
  assert(r.bytes().equals(source), `the bytes are the file (${r.bytes().length} of ${source.length})`);
  assert(r.headers['content-type'] === 'application/pdf' && r.headers['x-content-type-options'] === 'nosniff' && /^inline; filename="Service-Agreement-2026\.pdf"$/.test(r.headers['content-disposition'] || ''), `served as a PDF with its name (${r.headers['content-disposition']})`);
  assert(/no-store/.test(r.headers['cache-control'] || '') && r.headers['access-control-allow-origin'] === '*', 'not cached; readable by the phone app as before');
  assert(r.headers['content-length'] === String(source.length), 'the length is passed on');

  console.log('\n[2] byte ranges and HEAD');
  r = await get(t, { range: 'bytes=0-99' });
  assert(r.statusCode === 206 && r.bytes().equals(source.subarray(0, 100)) && r.headers['content-range'] === `bytes 0-99/${source.length}`, `a range is answered with that part (${r.statusCode} ${r.headers['content-range']})`);
  r = await get(t, { range: 'bytes=-50' });
  assert(r.statusCode === 206 && r.bytes().equals(source.subarray(source.length - 50)), 'the last bytes can be asked for');
  r = await get(t, { range: 'bytes=0-9, 20-29' });
  assert(r.statusCode === 200 && r.bytes().equals(source) && asked[asked.length - 1].range === null, 'a range this endpoint does not pass on gets the whole file');
  r = await get(t, { method: 'HEAD' });
  assert(r.statusCode === 200 && r.bytes().length === 0 && r.headers['content-length'] === String(source.length) && !r.headers.location, 'HEAD: headers only');

  console.log('\n[3] the signed copy');
  r = await get(signDocFileToken(doc, 'final'));
  assert(r.statusCode === 200 && r.bytes().equals(signed) && !r.headers.location && !leaks(r), `served as bytes too (${r.statusCode})`);
  assert(/-signed\.pdf"$/.test(r.headers['content-disposition'] || ''), 'named as the signed copy');

  console.log('\n[4] refusals are unchanged');
  r = await get(`${t.slice(0, -3)}abc`);
  assert(r.statusCode === 404, `a changed link (${r.statusCode})`);
  const gone = await mkDoc(`https://${HOST}/ws/${ws}/documents/gone-${S}.pdf`);
  r = await get(signDocFileToken(gone, 'source'));
  assert(r.statusCode === 404 && !leaks(r) && r.bytes().length === 0, `a file storage no longer has (${r.statusCode})`);
  const foreign = await mkDoc(`https://attacker9.public.blob.vercel-storage.com/ws/${ws}/documents/x.pdf`);
  BLOBS.set(`https://attacker9.public.blob.vercel-storage.com/ws/${ws}/documents/x.pdf`, source);
  const before = asked.length;
  r = await get(signDocFileToken(foreign, 'source'));
  assert(r.statusCode === 404 && asked.length === before, `a stored address in someone else's storage is never fetched (${r.statusCode})`);
  const otherWs = await mkDoc(`https://${HOST}/ws/00000000-0000-4000-8000-000000000000/documents/x.pdf`);
  r = await get(signDocFileToken(otherWs, 'source'));
  assert(r.statusCode === 404, `a stored address under another business's folder (${r.statusCode})`);
  const draft = await mkDoc(srcUrl, { status: 'sent', finalUrl: finUrl });
  r = await get(signDocFileToken(draft, 'final'));
  assert(r.statusCode === 404, `a signed copy of a document that is not complete (${r.statusCode})`);
  r = mockRes();
  await fileHandler({ method: 'POST', url: '/api/documents/file', query: { t }, headers: { host: 'localhost:3000', 'x-forwarded-for': '198.18.11.250' } }, r);
  assert(r.statusCode === 405, `only GET and HEAD (${r.statusCode})`);
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
