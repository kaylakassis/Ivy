// "It is on Blob storage" used to be enough for a stored file address. But
// anyone can open a Blob store of their own, keep a file at
// ws/<their workspace id>/..., and replace it whenever they like. So:
//   [1] only THIS app's own store counts (api/_lib/blobScope.js)
//   [2] a document cannot point at a PDF in someone else's store
//   [3] the signed copy is never made from a PDF whose bytes changed after
//       the server fingerprinted it (api/_lib/pdfStamp.js)
//   [4] the same, end to end: client signs, the file was swapped, no
//       signed copy exists and the document's history says why
//   [5] a lesson's "Open PDF" cannot lead to any website
//       (api/_lib/programCourse.js)
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-own-storage.test.mjs
import http from 'node:http';
import crypto from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import * as blobScope from '../api/_lib/blobScope.js';
import { isPlatformBlobUrl, assertPlatformBlobUrl } from '../api/_lib/safeUrl.js';
import { stampCompletedPdf } from '../api/_lib/pdfStamp.js';
import { cleanLesson } from '../api/_lib/programCourse.js';
import indexHandler from '../api/documents/index.js';
import idHandler from '../api/documents/[id].js';
import sendHandler from '../api/documents/send.js';
import signHandler from '../api/sign/[token].js';

const { isBlobHost, blobPathnameForWorkspace, blobPathnameForUser, uploadPrefix } = blobScope;
// Not there before the fix: the "before" run still loads, and fails on it.
const isOwnBlobHost = blobScope.isOwnBlobHost || (() => true);
const isOwnBlobUrl = blobScope.isOwnBlobUrl || (() => true);

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// ── Stand-in storage: our store, and a stranger's ─────────────────────
const OURS = 'ourstore7.public.blob.vercel-storage.com';
const THEIRS = 'attacker9.public.blob.vercel-storage.com';
const BLOBS = new Map();
const blobServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const pathname = new URL(req.url, 'http://x').searchParams.get('pathname');
    if (req.method !== 'PUT' || !pathname) { res.statusCode = 404; return res.end('{}'); }
    if (req.headers['x-vercel-blob-access'] === 'private') {
      res.statusCode = 400; res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ error: { code: 'bad_request', message: 'This store is public' } }));
    }
    const finalPath = pathname.replace(/\.pdf$/, `-${crypto.randomBytes(5).toString('hex')}.pdf`);
    const url = `https://${OURS}/${finalPath}`;
    BLOBS.set(url, Buffer.concat(chunks));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ url, downloadUrl: `${url}?download=1`, pathname: finalPath, contentType: 'application/pdf', contentDisposition: 'inline', etag: 'x' }));
  });
});
await new Promise((r) => blobServer.listen(0, '127.0.0.1', r));
process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${blobServer.address().port}`;
process.env.VERCEL_BLOB_RETRIES = '0';
const TOKEN = 'vercel_blob_rw_OurStore7_0123456789abcdef';
process.env.BLOB_READ_WRITE_TOKEN = TOKEN;
delete process.env.BLOB_EXTRA_STORE_IDS;

const outbox = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (s.includes('api.resend.com')) {
    const body = JSON.parse(init.body || '{}');
    outbox.push({ to: [].concat(body.to).join(','), subject: body.subject, html: body.html || '', attachments: body.attachments || [] });
    return { ok: true, status: 200, json: async () => ({ id: 'em_test' }), text: async () => '{}' };
  }
  if (s.includes('.blob.vercel-storage.com/')) {
    const buf = BLOBS.get(s.split('?')[0]);
    if (!buf) return { ok: false, status: 404, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, headers: new Headers({ 'content-length': String(buf.length) }), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
  }
  if (s.startsWith('http://127.0.0.1:')) return realFetch(url, init);
  return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
};

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, write() { return true; },
    end(s) { this.body = s ?? this.body; return this; } };
}
let ipN = 0;
async function call(handler, { method = 'GET', body = {}, query = {}, cookie } = {}) {
  const r = mockRes();
  await handler({ method, url: '/test', query, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'user-agent': 'own-storage-test/1.0', 'x-forwarded-for': `198.18.9.${(ipN++ % 220) + 10}`, ...(cookie ? { cookie } : {}) } }, r);
  return r;
}
async function pdf(text) {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  d.addPage([612, 792]).drawText(text, { x: 60, y: 720, size: 14, font: f });
  return Buffer.from(await d.save({ useObjectStreams: false }));
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const S = Date.now();
const users = [];

async function run() {
  await ensureSchemaApplied();
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`ownstore-${S}@example.com`}, 'x', 'Kay', NOW()) RETURNING id`).rows[0];
  users.push(u.id);
  const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.id}, 'Kay WS', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${ws}, 'Kay Studio', ${`ownstore-${S}`}, 'UTC')
    ON CONFLICT (workspace_id) DO UPDATE SET slug = EXCLUDED.slug`;
  const cookie = `ivy_session=${signSession(u.id)}`;
  const CLIENT = `ownstore-mia-${S}@example.com`;
  const clientId = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${ws}, 'Mia Client', ${CLIENT}, 'active') RETURNING id`).rows[0].id;
  const pre = uploadPrefix(ws);

  // ─────────────────────────────────────────────────────────────────
  console.log('\n[1] only this app\'s own store counts');
  assert(isBlobHost(OURS) && isOwnBlobHost(OURS), 'our public host');
  assert(isBlobHost('ourstore7.private.blob.vercel-storage.com'), 'our private host');
  assert(isBlobHost('OURSTORE7.PUBLIC.BLOB.VERCEL-STORAGE.COM'), 'capitals do not matter');
  assert(!isBlobHost(THEIRS) && !isOwnBlobHost(THEIRS), 'another store\'s host is not ours');
  assert(!isBlobHost('blob.vercel-storage.com') && !isBlobHost('public.blob.vercel-storage.com'), 'nor the bare storage host');
  assert(!isBlobHost('ourstore7.public.blob.vercel-storage.com.evil.example') && !isBlobHost('xourstore7.public.blob.vercel-storage.com') && !isBlobHost('ourstore7.evil.public.blob.vercel-storage.com'), 'nor a look-alike');
  assert(blobPathnameForWorkspace(`https://${OURS}/${pre}f.pdf`, ws) === `${pre}f.pdf`, 'our store + own folder → the pathname');
  assert(blobPathnameForWorkspace(`https://${THEIRS}/${pre}f.pdf`, ws) === null, 'own folder name, but in another store → null');
  assert(blobPathnameForUser(`https://${THEIRS}/user/${u.id}/me.jpg`, u.id) === null && blobPathnameForUser(`https://${OURS}/user/${u.id}/me.jpg`, u.id) === `user/${u.id}/me.jpg`, 'the per-user check follows the same rule');
  assert(isPlatformBlobUrl(`https://${OURS}/x.pdf`) && !isPlatformBlobUrl(`https://${THEIRS}/x.pdf`), 'isPlatformBlobUrl: ours yes, theirs no');
  let threw = false;
  try { assertPlatformBlobUrl(`https://${THEIRS}/${pre}f.pdf`, { what: 'PDF URL' }); } catch { threw = true; }
  assert(threw && assertPlatformBlobUrl(`https://${OURS}/${pre}f.pdf`) === `https://${OURS}/${pre}f.pdf`, 'the server never fetches from another store');
  assert(isOwnBlobUrl(`https://${OURS}/a.png`) && !isOwnBlobUrl(`https://${THEIRS}/a.png`) && !isOwnBlobUrl(`http://${OURS}/a.png`) && !isOwnBlobUrl(`https://u:p@${OURS}/a.png`) && !isOwnBlobUrl('not a url'), 'isOwnBlobUrl: https, ours, no sign-in part');
  process.env.BLOB_EXTRA_STORE_IDS = ' oldstore1 , ';
  assert(isBlobHost('oldstore1.public.blob.vercel-storage.com') && isBlobHost(OURS) && !isBlobHost(THEIRS), 'an older store can be named in BLOB_EXTRA_STORE_IDS');
  delete process.env.BLOB_EXTRA_STORE_IDS;
  // No token: nothing to compare with. Production trusts nothing; local
  // runs keep accepting any storage host, as before.
  const savedEnv = { t: process.env.BLOB_READ_WRITE_TOKEN, n: process.env.NODE_ENV, v: process.env.VERCEL_ENV };
  delete process.env.BLOB_READ_WRITE_TOKEN;
  process.env.VERCEL_ENV = 'production';
  assert(!isBlobHost(OURS) && !isBlobHost(THEIRS), 'no storage token in production: no host is trusted');
  delete process.env.VERCEL_ENV; delete process.env.NODE_ENV;
  assert(isBlobHost(THEIRS) && !isBlobHost('evil.example.com'), 'no storage token on a local run: any storage host, as before');
  process.env.BLOB_READ_WRITE_TOKEN = savedEnv.t;
  if (savedEnv.n !== undefined) process.env.NODE_ENV = savedEnv.n;
  if (savedEnv.v !== undefined) process.env.VERCEL_ENV = savedEnv.v;

  // ─────────────────────────────────────────────────────────────────
  console.log('\n[2] a document cannot point at a PDF in someone else\'s store');
  const agreed = await pdf('You pay 100 dollars');
  const swapped = await pdf('You pay 100000 dollars');
  const theirUrl = `https://${THEIRS}/${pre}documents/agreement.pdf`;
  BLOBS.set(theirUrl, agreed);
  let r = await call(indexHandler, { method: 'POST', cookie, body: { name: 'Agreement', kind: 'pdf' } });
  assert(r.statusCode === 201, `draft created (${r.statusCode})`);
  const doc = r.body.document;
  r = await call(idHandler, { method: 'PATCH', cookie, query: { id: doc.id }, body: { kind: 'pdf', fileUrl: theirUrl, fields: [] } });
  const stored = (await sql`SELECT file_url FROM documents WHERE id = ${doc.id}`).rows[0].file_url;
  assert(r.statusCode === 400 && stored === null, `refused, nothing stored (${r.statusCode}: ${r.body?.error || ''})`);

  // ─────────────────────────────────────────────────────────────────
  console.log('\n[3] the signed copy is only made from the fingerprinted file');
  const fields = [{ id: 'sig1', type: 'signature', page: 0, x: 0.1, y: 0.7, w: 0.3, h: 0.06, required: true, signerIndex: 0 }];
  const signers = [{ order_index: 0, name: 'Mia Client', email: CLIENT, signed_at: new Date(), ip: '198.18.9.1', user_agent: 'x', field_values: [{ id: 'sig1', value: PNG_1x1 }] }];
  const stamp = (bytes, expected) => stampCompletedPdf({ pdfBytes: bytes, fields, signers, hash: 'a'.repeat(64), business: 'Kay Studio',
    doc: { id: doc.id, name: 'Agreement', ...(expected === undefined ? {} : { source_pdf_sha256: expected }) } });
  let out = await stamp(agreed, sha(agreed)).catch((e) => e);
  assert(out instanceof Uint8Array && out.length > agreed.length, 'same bytes as the fingerprint: stamped');
  out = await stamp(swapped, sha(agreed)).catch((e) => e);
  assert(out instanceof Error && out.code === 'source_pdf_changed', `different bytes: refused (${out instanceof Error ? out.message : 'stamped'})`);
  out = await stamp(agreed, sha(agreed).toUpperCase()).catch((e) => e);
  assert(out instanceof Uint8Array, 'the comparison ignores the fingerprint\'s letter case');
  out = await stamp(agreed, null).catch((e) => e);
  assert(out instanceof Uint8Array, 'a document from before fingerprints existed is still stamped');

  // ─────────────────────────────────────────────────────────────────
  console.log('\n[4] end to end: the file is swapped while the client is signing');
  const signFlow = async (name, swap) => {
    const url = `https://${OURS}/${pre}documents/${name}-${S}.pdf`;
    BLOBS.set(url, agreed);
    let q = await call(indexHandler, { method: 'POST', cookie, body: { name, kind: 'pdf' } });
    const d = q.body.document;
    q = await call(idHandler, { method: 'PATCH', cookie, query: { id: d.id }, body: { kind: 'pdf', fileUrl: url, fields } });
    if (q.statusCode !== 200) return { error: `attach ${q.statusCode} ${q.body?.error}` };
    q = await call(sendHandler, { method: 'POST', cookie, body: { id: d.id, recipients: [{ clientId }] } });
    if (q.statusCode !== 200) return { error: `send ${q.statusCode} ${q.body?.error}` };
    const mail = outbox.filter((m) => m.to.includes(CLIENT) && /Action needed/.test(m.subject)).pop();
    const token = ((mail?.html || '').match(/\/sign\/([^"'\s<?]+)/) || [])[1];
    await call(signHandler, { method: 'GET', query: { token } });
    if (swap) BLOBS.set(url, swapped);
    const mailsBefore = outbox.length;
    q = await call(signHandler, { method: 'POST', query: { token }, body: { consent: true, fields: [{ id: 'sig1', value: PNG_1x1 }] } });
    const row = (await sql`SELECT status, final_pdf_url, final_pdf_sha256, activity FROM documents WHERE id = ${d.id}`).rows[0];
    return { status: q.statusCode, row, mails: outbox.slice(mailsBefore) };
  };
  const honest = await signFlow('Honest', false);
  assert(!honest.error && honest.status === 200 && honest.row.status === 'completed' && !!honest.row.final_pdf_url, `untouched file: signed copy made as before (${honest.error || honest.status})`);
  assert((honest.mails || []).some((m) => /^Signed:/.test(m.subject) && m.attachments.length === 1), 'and emailed');
  const cheat = await signFlow('Swapped', true);
  assert(!cheat.error && cheat.status === 200 && cheat.row.status === 'completed', `swapped file: the signature itself is still recorded (${cheat.error || cheat.status})`);
  assert(!cheat.error && cheat.row.final_pdf_url === null && cheat.row.final_pdf_sha256 === null, 'but no signed copy is made from the swapped file');
  assert(!cheat.error && !(cheat.mails || []).some((m) => m.attachments.length > 0), 'and none is emailed');
  const note = (cheat.row?.activity || []).find((a) => a.kind === 'file_changed');
  assert(!!note && /not the same file/.test(note.text) && !/[\u2013\u2014]/.test(note.text), `the document's history says why (${note?.text || 'no entry'})`);

  // ─────────────────────────────────────────────────────────────────
  console.log('\n[5] a lesson\'s "Open PDF"');
  const lesson = (fileUrl) => cleanLesson({ title: 'Week 1', fileUrl, fileName: 'guide.pdf' }, 'pdf', ws);
  assert(!!lesson('https://evil.example/x.public.blob.vercel-storage.com/guide.pdf').error, 'an address on another website that only mentions the storage host is refused');
  assert(!!lesson('https://evil.example/?a=.blob.vercel-storage.com/').error, 'also with the name in the query');
  assert(!!lesson(`https://${THEIRS}/${pre}programs/guide.pdf`).error, 'a file in another store is refused');
  assert(!!lesson(`https://${OURS}/ws/00000000-0000-4000-8000-000000000000/programs/guide.pdf`).error, 'another business\'s folder is refused');
  assert(!!lesson(`https://${OURS}/user/${u.id}/guide.pdf`).error && !!lesson(`http://${OURS}/${pre}programs/guide.pdf`).error && !!lesson('').error, 'a user folder, plain http and an empty address are refused');
  const mine = `https://${OURS}/${pre}programs/1-guide.pdf`;
  assert(lesson(mine).value?.file_url === mine, 'a PDF uploaded to this business\'s folder is accepted');
  const legacy = `https://${OURS}/programs/1700000000000-guide.pdf`;
  assert(lesson(legacy).value?.file_url === legacy, 'a PDF uploaded by an older iPhone build (no folder) still saves');
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    blobServer.close();
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
