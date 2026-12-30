// A count on uploads, per account.
//
// The eight upload endpoints each check a file's type, its size and that
// it lands in the business's own folder, but none of them counted: a
// signed-in account could ask for upload after upload (course video is up
// to 500 MB a file) and stored files are paid for by the gigabyte.
//
//   [1] every upload endpoint is counted, in one shared count per account
//   [2] 120 an hour: the 121st is refused with 429 and a plain message,
//       another account is untouched, and an hour later it works again
//   [3] 600 a day
//   [4] course video and audio have a tighter count (30 an hour, 120 a
//       day); documents and images for the same course are not held to it
//   [5] the storage service's "upload finished" call is never counted
//   [6] an operator is never refused
//
// Run: node --import ./tests/bootstrap.mjs ./tests/upload-limits.test.mjs
import { readFileSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { uploadPrefix } from '../api/_lib/blobScope.js';
import { UPLOAD_LIMITS, UPLOAD_LIMIT_CODE } from '../api/_lib/uploadPace.js';
import programsToken from '../api/programs/upload-token.js';
import brandingToken from '../api/account/branding-logo-token.js';
import clientsToken from '../api/clients/upload-token.js';
import clientPhotoToken from '../api/clients/photo-token.js';
import messagesToken from '../api/messages/upload-token.js';
import servicePhotoToken from '../api/calendar/services/photo-token.js';
import bookingsToken from '../api/calendar/bookings/upload-token.js';
import documentsToken from '../api/documents/upload-token.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { if (s !== undefined) { try { this.body = JSON.parse(s); } catch { this.body = s; } } return this; } };
}
function mkReq({ body = {}, cookie } = {}) {
  return { method: 'POST', url: '/api/test', query: {}, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-forwarded-for': '198.51.100.44', ...(cookie ? { cookie } : {}) } };
}
const call = async (h, o) => { const r = mockRes(); await h(mkReq(o), r); return r; };

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const userIds = [];
async function mkOwner(tag, { admin = false } = {}) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type)
    VALUES (${`uploads-${tag}-${S}@example.com`}, 'x', 'Upload Owner', NOW(), ${admin ? 'super_admin' : 'regular'}) RETURNING id`;
  userIds.push(u.rows[0].id);
  // An operator is an account on the SUPER_ADMIN_EMAIL allowlist; the
  // user_type label alone opens nothing (api/_lib/admin.js).
  if (admin) process.env.SUPER_ADMIN_EMAIL = [process.env.SUPER_ADMIN_EMAIL, `uploads-${tag}-${S}@example.com`].filter(Boolean).join(',');
  const w = await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.rows[0].id}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`;
  return { userId: u.rows[0].id, workspaceId: w.rows[0].id, cookie: `ivy_session=${signSession(u.rows[0].id)}`, prefix: uploadPrefix(w.rows[0].id) };
}
let fileN = 0;
const ask = (o, handler, { ext = 'png', kind = null } = {}) => call(handler, { cookie: o.cookie,
  body: { type: 'blob.generate-client-token', payload: { pathname: `${o.prefix}t/f-${++fileN}.${ext}`, clientPayload: kind ? JSON.stringify({ kind }) : null, multipart: false } } });
const count = async (o, key) => (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`${key}:${o.userId}`}`).rows[0].n;
// Put n uploads on the account without making n requests.
const backfill = (o, key, n, age = '10 minutes') => sql.query(
  `INSERT INTO rate_limits (key, attempted_at) SELECT $1, NOW() - $3::interval FROM generate_series(1, $2::int)`,
  [`${key}:${o.userId}`, n, age]);

const ENDPOINTS = [
  ['course files', programsToken, 'api/programs/upload-token.js', 'pdf'],
  ['the business logo', brandingToken, 'api/account/branding-logo-token.js', 'png'],
  ['client files', clientsToken, 'api/clients/upload-token.js', 'pdf'],
  ['client photos', clientPhotoToken, 'api/clients/photo-token.js', 'png'],
  ['message attachments', messagesToken, 'api/messages/upload-token.js', 'png'],
  ['service photos', servicePhotoToken, 'api/calendar/services/photo-token.js', 'png'],
  ['booking files', bookingsToken, 'api/calendar/bookings/upload-token.js', 'png'],
  ['documents', documentsToken, 'api/documents/upload-token.js', 'pdf'],
];

async function run() {
  await ensureSchemaApplied();
  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_abc123store_testsecretvalue0000000000';
  try {
    console.log('\n[1] every upload endpoint is counted, in one count per account');
    const A = await mkOwner('a');
    let n = 0;
    for (const [label, handler, file, ext] of ENDPOINTS) {
      const r = await ask(A, handler, { ext });
      n += 1;
      const now = await count(A, 'uploads:hour');
      assert(r.statusCode === 200 && typeof r.body?.clientToken === 'string' && now === n, `${label}: allowed and counted (${r.statusCode}, ${now} so far)`);
      assert(/uploadsLimited\(req, res, user/.test(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')), `${label}: the endpoint asks before giving permission`);
    }
    assert(await count(A, 'uploads:day') === ENDPOINTS.length, 'the same uploads are counted toward the day');

    console.log('\n[2] 120 an hour');
    assert(UPLOAD_LIMITS.perHour === 120 && UPLOAD_LIMITS.perDay === 600 && UPLOAD_LIMITS.largePerHour === 30 && UPLOAD_LIMITS.largePerDay === 120, 'the limits are 120 an hour and 600 a day, 30 and 120 for video and audio');
    const B = await mkOwner('b');
    await backfill(B, 'uploads:hour', 119);
    let r = await ask(B, messagesToken);
    assert(r.statusCode === 200, `the 120th upload in an hour is allowed (${r.statusCode})`);
    r = await ask(B, messagesToken);
    assert(r.statusCode === 429 && r.body?.code === UPLOAD_LIMIT_CODE && !r.body?.clientToken, `the 121st is refused and gets no permission (${r.statusCode} ${r.body?.code})`);
    assert(/uploads/i.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || '') && Number(r.headers['retry-after']) > 0, `with a plain message ("${r.body?.error}")`);
    r = await ask(B, documentsToken, { ext: 'pdf' });
    assert(r.statusCode === 429, 'on every upload endpoint, not only the one that reached the limit');
    const C = await mkOwner('c');
    r = await ask(C, messagesToken);
    assert(r.statusCode === 200, `another account is untouched (${r.statusCode})`);
    await sql`UPDATE rate_limits SET attempted_at = attempted_at - INTERVAL '61 minutes' WHERE key = ${`uploads:hour:${B.userId}`}`;
    r = await ask(B, messagesToken);
    assert(r.statusCode === 200, `an hour later uploads work again (${r.statusCode})`);

    console.log('\n[3] 600 a day');
    const D = await mkOwner('d');
    await backfill(D, 'uploads:day', 600, '5 hours');
    r = await ask(D, clientsToken, { ext: 'pdf' });
    assert(r.statusCode === 429 && r.body?.code === UPLOAD_LIMIT_CODE, `the 601st upload in a day is refused (${r.statusCode})`);
    await sql`UPDATE rate_limits SET attempted_at = attempted_at - INTERVAL '20 hours' WHERE key = ${`uploads:day:${D.userId}`}`;
    r = await ask(D, clientsToken, { ext: 'pdf' });
    assert(r.statusCode === 200, `a day later uploads work again (${r.statusCode})`);

    console.log('\n[4] course video and audio');
    const E = await mkOwner('e');
    r = await ask(E, programsToken, { ext: 'mp4', kind: 'video' });
    assert(r.statusCode === 200 && await count(E, 'uploads:large:hour') === 1 && await count(E, 'uploads:hour') === 1, `a video counts as an upload and as a large one (${r.statusCode})`);
    r = await ask(E, programsToken, { ext: 'pdf' });
    assert(r.statusCode === 200 && await count(E, 'uploads:large:hour') === 1, 'a course document is not counted as large');
    await backfill(E, 'uploads:large:hour', 29);
    r = await ask(E, programsToken, { ext: 'mp3', kind: 'audio' });
    assert(r.statusCode === 429 && r.body?.code === UPLOAD_LIMIT_CODE, `the 31st video or audio file in an hour is refused (${r.statusCode})`);
    r = await ask(E, programsToken, { ext: 'png', kind: 'image' });
    assert(r.statusCode === 200, `an image for the same course still uploads (${r.statusCode})`);
    const F = await mkOwner('f');
    await backfill(F, 'uploads:large:day', 120, '5 hours');
    r = await ask(F, programsToken, { ext: 'mp4', kind: 'video' });
    assert(r.statusCode === 429, `the 121st video or audio file in a day is refused (${r.statusCode})`);

    console.log('\n[5] the storage service\'s "upload finished" call');
    const before = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key LIKE 'uploads:%'`).rows[0].n;
    r = await call(clientsToken, { body: { type: 'blob.upload-completed', payload: { blob: { url: 'https://x.public.blob.vercel-storage.com/f.png', pathname: 'f.png' }, tokenPayload: null } } });
    const after = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key LIKE 'uploads:%'`).rows[0].n;
    assert(after === before && r.statusCode !== 429, `is not counted and not refused by the limit (${r.statusCode})`);

    console.log('\n[6] an operator');
    const O = await mkOwner('op', { admin: true });
    await backfill(O, 'uploads:hour', 500);
    r = await ask(O, messagesToken);
    assert(r.statusCode === 200, `is never refused (${r.statusCode})`);
  } finally {
    for (const id of userIds) {
      await sql`DELETE FROM rate_limits WHERE key LIKE ${`uploads:%:${id}`} OR key = ${`writes:${id}`}`.catch(() => {});
      await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
    }
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
