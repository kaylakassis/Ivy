// A file storage allowance per business (api/_lib/storageAllowance.js).
//
// Uploads were limited per file and per hour but not in total, so an
// account could keep adding files for as long as it liked. Now the total
// under a business's folder is read from the file store, cached, and
// checked when the browser asks for permission to upload.
//
//   [1] measuring: adds up the business's own folder, page by page
//   [2] the cached figure: when it is trusted and when it is read again
//   [3] the allowance: default, the site-wide setting, one business's own
//   [4] failing open: a store that cannot be listed never blocks an upload
//   [5] every upload route refuses a full business and lets others through
//   [6] the owner's status endpoint, and the message the browser shows
//   [7] the operator: sees usage, changes one business's allowance
//
// Run: node --import ./tests/bootstrap.mjs ./tests/storage-allowance.test.mjs
process.env.BLOB_READ_WRITE_TOKEN ||= 'vercel_blob_rw_teststore0000000_testsecret000000000000000000';
process.env.SUPER_ADMIN_EMAIL = `storage-admin-${Date.now()}@example.com`;
delete process.env.STORAGE_ALLOWANCE_GB;
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import {
  measureWorkspace, storageState, storageFull, allowanceGbFor, defaultAllowanceGb, storageFullMessage,
  DEFAULT_ALLOWANCE_GB, STORAGE_FULL_CODE, storageBackoff, MEASURE_BUDGET_MS,
} from '../api/_lib/storageAllowance.js';
import { explainRefusal, UPLOAD_REFUSED_MESSAGE } from '../src/lib/uploadRefusal.js';
import storageHandler from '../api/account/storage.js';
import adminUser from '../api/admin/users/[id].js';
import adminUsers from '../api/admin/users.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GB = 1024 ** 3;
const MB = 1024 ** 2;

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const HDR = { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', 'user-agent': 'test' };
async function call(handler, { method = 'POST', cookie, body, query = {} } = {}) {
  const res = mkRes();
  await handler({ method, url: '/test', query, body, headers: { ...HDR, ...(cookie ? { cookie } : {}) }, on() {} }, res);
  return res;
}

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
async function mkBusiness(tag) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`storage-${tag}-${S}@example.com`}, 'x', ${`Owner ${tag}`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, ${`Studio ${tag}`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  return { uid, wid, cookie: `ivy_session=${signSession(uid)}` };
}
const setUsage = (wid, bytes, { ageMinutes = 0, files = 3 } = {}) => sql`
  INSERT INTO workspace_storage (workspace_id, bytes, files, measured_at)
  VALUES (${wid}, ${bytes}, ${files}, NOW() - make_interval(mins => ${ageMinutes}))
  ON CONFLICT (workspace_id) DO UPDATE SET bytes = EXCLUDED.bytes, files = EXCLUDED.files, measured_at = EXCLUDED.measured_at,
    scan_cursor = NULL, scan_bytes = 0, scan_files = 0`;
const usageRow = async (wid) => (await sql`SELECT bytes::bigint AS bytes, files, measured_at, scan_cursor, scan_bytes::bigint AS scan_bytes, scan_files FROM workspace_storage WHERE workspace_id = ${wid}`).rows[0];
// A stand-in for the file store's list call that records how it was asked.
function fakeStore(sizes, opts = {}) {
  const { pageSize = 1000 } = opts;
  const calls = [];
  const listImpl = async ({ prefix, cursor, limit, abortSignal }) => {
    calls.push({ prefix, cursor, limit, timed: abortSignal instanceof AbortSignal });
    if (opts.failAt != null && calls.length >= opts.failAt) throw new Error('store is down');
    if (opts.tick) opts.tick();
    const start = cursor ? Number(cursor) : 0;
    const page = sizes.slice(start, start + pageSize);
    const next = start + pageSize;
    return { blobs: page.map((size, i) => ({ pathname: `${prefix}f${start + i}.bin`, size })), hasMore: next < sizes.length, cursor: next < sizes.length ? String(next) : undefined };
  };
  return { listImpl, calls };
}
const broken = { listImpl: async () => { throw new Error('store is down'); } };

await ensureSchemaApplied();
const a = await mkBusiness('a');

console.log('\n[1] measuring a business');
let store = fakeStore([5 * MB, 7 * MB, 100]);
let m = await measureWorkspace(a.wid, store);
assert(m.bytes === 12 * MB + 100 && m.files === 3 && m.done === true && m.cursor === null, 'the sizes of its files are added up');
assert(store.calls.length === 1 && store.calls[0].prefix === `ws/${a.wid}/` && store.calls[0].limit === 1000, "only the business's own folder is listed");
assert(store.calls[0].timed === true && MEASURE_BUDGET_MS === 2500, 'each read of the store has a time limit, 2.5 seconds for one check');
store = fakeStore(Array(2500).fill(MB));
m = await measureWorkspace(a.wid, store);
assert(m.bytes === 2500 * MB && m.files === 2500 && m.done === true && store.calls.length === 3 && store.calls[1].cursor === '1000' && store.calls[2].cursor === '2000', 'a folder longer than one page is read to the end');
// A folder too big to read in the time allowed: each page here "takes" a second.
let t = 0;
store = fakeStore(Array(10).fill(MB), { pageSize: 2, tick: () => { t += 1000; } });
m = await measureWorkspace(a.wid, { ...store, budgetMs: 2500, clock: () => t });
assert(m.done === false && m.files === 6 && m.bytes === 6 * MB && m.cursor === '6' && store.calls.length === 3, 'reading stops when its 2.5 seconds are used, and says where it got to');
t = 0;
const second = await measureWorkspace(a.wid, { ...store, budgetMs: 2500, clock: () => t, resume: m });
assert(second.done === true && second.files === 10 && second.bytes === 10 * MB && store.calls[3].cursor === '6', 'the next read carries on from there and finishes with the full total');
store = fakeStore(Array(10).fill(MB), { pageSize: 2, failAt: 3 });
m = await measureWorkspace(a.wid, store);
assert(m.done === false && m.files === 4 && m.cursor === '4', 'a store that fails part way keeps what was counted');
let threw = null;
try { await measureWorkspace(a.wid, fakeStore([MB], { failAt: 1 })); } catch (e) { threw = e.message; }
assert(threw === 'store is down', 'a store that cannot be read at all says so');

console.log('\n[2] the cached figure');
store = fakeStore([3 * GB]);
let st = await storageState(a.wid, store);
assert(st.measured === true && st.bytes === 3 * GB && st.files === 1 && st.full === false, 'the first check measures');
let row = await usageRow(a.wid);
assert(Number(row.bytes) === 3 * GB && row.files === 1 && row.measured_at && row.scan_cursor === null, 'and stores what it found');
store = fakeStore([9 * GB]);
st = await storageState(a.wid, store);
assert(st.measured === false && st.bytes === 3 * GB && store.calls.length === 0, 'a second check the same day uses the stored figure and does not list again');
await setUsage(a.wid, 3 * GB, { ageMinutes: 23 * 60 });
st = await storageState(a.wid, store);
assert(st.measured === false && store.calls.length === 0, 'after 23 hours it is still trusted');
await setUsage(a.wid, 3 * GB, { ageMinutes: 25 * 60 });
st = await storageState(a.wid, store);
assert(st.measured === true && st.bytes === 9 * GB, 'after a day it is measured again');
// Near the allowance the figure is refreshed every ten minutes.
await setUsage(a.wid, 45 * GB, { ageMinutes: 5 });
store = fakeStore([51 * GB]);
st = await storageState(a.wid, store);
assert(st.measured === false && st.full === false, 'at 90% of the allowance a 5-minute-old figure is trusted');
await setUsage(a.wid, 45 * GB, { ageMinutes: 11 });
st = await storageState(a.wid, store);
assert(st.measured === true && st.bytes === 51 * GB && st.full === true, 'an 11-minute-old one is measured again, and the business is now full');
store = fakeStore([10 * GB]);
await setUsage(a.wid, 51 * GB, { ageMinutes: 11 });
st = await storageState(a.wid, store);
assert(st.full === false && st.bytes === 10 * GB, 'after deleting files it has room again within ten minutes');
assert((await storageState('00000000-0000-4000-8000-000000000000', store)) === null, 'a business that does not exist has no state');
// A folder too big for one check is read across several, never holding one up.
const big = await mkBusiness('big');
t = 0;
store = fakeStore(Array(8).fill(10 * GB), { pageSize: 2, tick: () => { t += 1000; } });
const piece = { ...store, budgetMs: 2500, clock: () => t };
st = await storageState(big.wid, piece);
assert(st.measured === false && st.partial === true && st.bytes === 60 * GB && st.measuredAt === null && st.full === true, 'first check: six of eight files counted, already over 50 GB, so it is full on the count so far');
row = await usageRow(big.wid);
assert(row.scan_cursor === '6' && Number(row.scan_bytes) === 60 * GB && row.measured_at === null, 'where it got to is saved');
t = 0;
st = await storageState(big.wid, piece);
assert(st.measured === true && st.partial === false && st.bytes === 80 * GB && st.files === 8 && store.calls.length === 4 && store.calls[3].cursor === '6', 'second check: carries on and finishes with the full total');
row = await usageRow(big.wid);
assert(row.scan_cursor === null && Number(row.scan_bytes) === 0 && Number(row.bytes) === 80 * GB, 'and the saved place is cleared');
// Re-reading a big folder after files were deleted: the last full figure
// stands until the new read finishes.
await sql`UPDATE workspace_storage SET measured_at = NOW() - INTERVAL '11 minutes' WHERE workspace_id = ${big.wid}`;
t = 0;
store = fakeStore(Array(8).fill(GB), { pageSize: 2, tick: () => { t += 1000; } });
const piece2 = { ...store, budgetMs: 2500, clock: () => t };
st = await storageState(big.wid, piece2);
assert(st.bytes === 80 * GB && st.full === true && st.partial === false, 'a re-read in progress does not let a full business through early');
t = 0;
st = await storageState(big.wid, piece2);
assert(st.measured === true && st.bytes === 8 * GB && st.full === false, 'when it finishes, the business has its room back');
// A small first read of a business with little in it.
const small = await mkBusiness('small');
t = 0;
store = fakeStore(Array(8).fill(MB), { pageSize: 2, tick: () => { t += 1000; } });
st = await storageState(small.wid, { ...store, budgetMs: 2500, clock: () => t });
assert(st.partial === true && st.bytes === 6 * MB && st.full === false, 'a count in progress that is under the allowance does not refuse anyone');
// The saved place stops working (the store refuses it): start over.
st = await storageState(small.wid, { listImpl: async () => { throw new Error('bad cursor'); } });
row = await usageRow(small.wid);
assert(st.bytes === null && st.full === false && row.scan_cursor === null && Number(row.scan_bytes) === 0, 'a count that cannot be carried on is dropped and starts over next time');

console.log('\n[3] the allowance');
assert(DEFAULT_ALLOWANCE_GB === 50 && defaultAllowanceGb() === 50 && st.allowanceGb === 50 && st.allowanceBytes === 50 * GB, 'the default is 50 GB');
process.env.STORAGE_ALLOWANCE_GB = '120';
assert(defaultAllowanceGb() === 120 && allowanceGbFor(null) === 120, 'STORAGE_ALLOWANCE_GB changes it for every business');
for (const bad of ['', 'lots', '0', '-5', '99999999']) { process.env.STORAGE_ALLOWANCE_GB = bad; if (defaultAllowanceGb() !== 50) { assert(false, `a nonsense setting (${bad || 'empty'}) falls back to 50`); } }
assert(true, 'a missing or nonsense setting falls back to 50');
delete process.env.STORAGE_ALLOWANCE_GB;
assert(allowanceGbFor(200) === 200 && allowanceGbFor(0) === 50 && allowanceGbFor('x') === 50, "one business's own figure wins when it is sensible");
await sql`UPDATE workspaces SET storage_allowance_gb = 5 WHERE id = ${a.wid}`;
await setUsage(a.wid, 6 * GB);
st = await storageState(a.wid, store);
assert(st.allowanceGb === 5 && st.full === true, 'a business given 5 GB is full at 6 GB');
await sql`UPDATE workspaces SET storage_allowance_gb = 500 WHERE id = ${a.wid}`;
await setUsage(a.wid, 60 * GB);
st = await storageState(a.wid, store);
assert(st.allowanceGb === 500 && st.full === false, 'a business given 500 GB is not full at 60 GB');
await sql`UPDATE workspaces SET storage_allowance_gb = NULL WHERE id = ${a.wid}`;
assert(/^Your business has used all 50 GB of its file storage\. /.test(storageFullMessage(50)) && !/[\u2013\u2014]/.test(storageFullMessage(50)), 'the message names the allowance in plain words');

console.log('\n[4] failing open');
const b = await mkBusiness('b');
// With no listing of its own to use, and the real store unreachable:
// nothing is read while tests have it switched off...
st = await storageState(b.wid);
assert(st.bytes === null && st.full === false && process.env.STORAGE_MEASURE === 'off', 'the test suites never contact the file store');
// ...and in production one failure leaves the store alone for five minutes.
storageBackoff.until = Date.now() + 60_000;
process.env.STORAGE_MEASURE = 'on';
const tBack = Date.now();
st = await storageState(b.wid);
process.env.STORAGE_MEASURE = 'off';
storageBackoff.until = 0;
assert(st.bytes === null && st.full === false && Date.now() - tBack < 1000, 'after a failed read the store is not asked again for a while, so uploads do not queue behind an outage');
st = await storageState(b.wid, broken);
assert(st.bytes === null && st.full === false, 'never measured and the store is down: nothing is known, so not full');
let res = mkRes();
assert((await storageFull({ headers: HDR }, res, b.wid, broken)) === false && res.body === undefined, 'the upload is allowed');
await setUsage(b.wid, 2 * GB, { ageMinutes: 25 * 60 });
st = await storageState(b.wid, broken);
assert(st.bytes === 2 * GB && st.measured === false && st.full === false, 'measured before and the store is down: the last figure stands');
await setUsage(b.wid, 55 * GB, { ageMinutes: 25 * 60 });
res = mkRes();
assert((await storageFull({ headers: HDR }, res, b.wid, broken)) === true && res.statusCode === 403, 'a business already known to be full stays refused while the store is down');
res = mkRes();
assert((await storageFull({ headers: HDR }, res, null)) === false, 'no business, no check');

console.log('\n[5] every upload route');
const routes = [
  ['api/clients/upload-token.js', null], ['api/clients/photo-token.js', null], ['api/messages/upload-token.js', null],
  ['api/documents/upload-token.js', null], ['api/account/branding-logo-token.js', null], ['api/calendar/services/photo-token.js', null],
  ['api/calendar/bookings/upload-token.js', null], ['api/programs/upload-token.js', JSON.stringify({ kind: 'image' })],
];
const full = await mkBusiness('full');
const roomy = await mkBusiness('roomy');
await setUsage(full.wid, 50 * GB);
await setUsage(roomy.wid, 49 * GB, { ageMinutes: 1 });
const tokenBody = (wid, clientPayload) => ({ type: 'blob.generate-client-token', payload: { pathname: `ws/${wid}/photo.png`, callbackUrl: 'https://www.joinivy.ai/api/x', clientPayload, multipart: false } });
for (const [file, clientPayload] of routes) {
  const handler = (await import(path.join(ROOT, file))).default;
  const refused = await call(handler, { cookie: full.cookie, body: tokenBody(full.wid, clientPayload) });
  const allowed = await call(handler, { cookie: roomy.cookie, body: tokenBody(roomy.wid, clientPayload) });
  assert(refused.statusCode === 403 && refused.body?.code === STORAGE_FULL_CODE && refused.body.error === storageFullMessage(50)
    && allowed.statusCode === 200 && allowed.body?.type === 'blob.generate-client-token' && typeof allowed.body.clientToken === 'string',
  `${file}: a full business is refused, one with room gets its permission (${refused.statusCode}/${allowed.statusCode})`);
}
// A route added later cannot forget the check: any route that hands out
// upload permission for a business must call it.
const walk = (dir) => readdirSync(dir).flatMap((f) => { const p = path.join(dir, f); return statSync(p).isDirectory() ? walk(p) : (p.endsWith('.js') ? [p] : []); });
const tokenRoutes = walk(path.join(ROOT, 'api')).filter((p) => { const t = readFileSync(p, 'utf8'); return /from '@vercel\/blob\/client'/.test(t) && /handleUpload\(/.test(t) && /ensureActiveWorkspace\(/.test(t); });
const missing = tokenRoutes.filter((p) => !/if \(await storageFull\(req, res, workspaceId\)\) return;/.test(readFileSync(p, 'utf8')));
assert(tokenRoutes.length === routes.length && missing.length === 0, `all ${tokenRoutes.length} routes that give a business upload permission make the check${missing.length ? ` (missing: ${missing.map((p) => path.relative(ROOT, p)).join(', ')})` : ''}`);
// The store's own "upload finished" call carries no session and is not
// refused: the file is already stored.
const done = await call((await import(path.join(ROOT, 'api/clients/upload-token.js'))).default, { body: { type: 'blob.upload-completed', payload: { blob: { url: 'https://x', pathname: `ws/${full.wid}/a.png` }, tokenPayload: null } } });
assert(done.statusCode !== 403, 'the "upload finished" call from the file store is not treated as a new upload');
// The operator is never refused (same rule as the upload count).
await sql`UPDATE users SET email = ${process.env.SUPER_ADMIN_EMAIL}, user_type = 'super_admin' WHERE id = ${full.uid}`;
res = mkRes();
assert((await storageFull({ headers: { ...HDR, cookie: full.cookie } }, res, full.wid)) === false, 'the operator can upload to a full business');
await sql`UPDATE users SET email = ${`storage-full-${S}@example.com`}, user_type = 'regular' WHERE id = ${full.uid}`;

console.log('\n[6] what the owner is told');
res = await call(storageHandler, { method: 'GET', cookie: full.cookie });
assert(res.statusCode === 200 && res.body.full === true && res.body.usedBytes === 50 * GB && res.body.allowanceGb === 50 && res.body.message === storageFullMessage(50)
  && res.headers['cache-control'] === 'no-store', 'the status endpoint says a full business is full, with the message');
res = await call(storageHandler, { method: 'GET', cookie: roomy.cookie });
assert(res.statusCode === 200 && res.body.full === false && res.body.message === null && res.body.usedBytes === 49 * GB, 'and that one with room is not');
res = await call(storageHandler, { method: 'GET' });
assert(res.statusCode === 401, 'signed out, it answers nothing');
res = await call(storageHandler, { method: 'POST', cookie: roomy.cookie });
assert(res.statusCode === 405, 'it only reads');
const libraryError = new Error('Vercel Blob: Failed to  retrieve the client token');
let shown = await explainRefusal(libraryError, { getStorage: async () => ({ full: true, message: storageFullMessage(50) }) });
assert(shown.message === storageFullMessage(50) && shown.code === 'storage-full', 'a refused upload at a full business shows the storage message, not the library error');
shown = await explainRefusal(libraryError, { getStorage: async () => ({ full: false, message: null }) });
assert(shown.message === UPLOAD_REFUSED_MESSAGE && !/vercel|token/i.test(shown.message), 'any other refusal shows one plain sentence');
shown = await explainRefusal(libraryError, { getStorage: async () => { throw new Error('offline'); } });
assert(shown.message === UPLOAD_REFUSED_MESSAGE, 'so does a refusal whose reason cannot be fetched');
const other = new Error('File is too large');
assert((await explainRefusal(other, { getStorage: async () => { throw new Error('must not be called'); } })) === other, 'an error from the upload itself is passed on unchanged');
assert(/throw await explainRefusal\(err\)/.test(readFileSync(path.join(ROOT, 'src/lib/blobUpload.js'), 'utf8')), 'the upload helper uses it');

console.log('\n[7] the operator');
const admin = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type, terms_version, terms_accepted_at)
  VALUES (${process.env.SUPER_ADMIN_EMAIL}, 'x', 'Operator', NOW(), 'super_admin', '2026-05-05', NOW()) RETURNING id`).rows[0].id;
const adminCookie = `ivy_session=${signSession(admin)}`;
res = await call(adminUser, { method: 'PATCH', cookie: adminCookie, query: { id: full.uid }, body: { storageAllowanceGb: 200 } });
assert(res.statusCode === 200 && (await sql`SELECT storage_allowance_gb FROM workspaces WHERE id = ${full.wid}`).rows[0].storage_allowance_gb === 200, "the operator can raise one business's allowance");
res = mkRes();
assert((await storageFull({ headers: { ...HDR, cookie: full.cookie } }, res, full.wid)) === false, 'and that business can upload again at once');
const audit = (await sql`SELECT meta FROM audit_events WHERE action = 'user.storage_allowance' AND target_user_id = ${full.uid} ORDER BY created_at DESC LIMIT 1`).rows[0];
assert(audit && audit.meta.to === 200 && audit.meta.from === null && audit.meta.workspaceId === full.wid, 'the change is written to the audit log with the old and new figure');
for (const bad of [0, -1, 2.5, 'ten', 10001]) {
  res = await call(adminUser, { method: 'PATCH', cookie: adminCookie, query: { id: full.uid }, body: { storageAllowanceGb: bad } });
  if (res.statusCode !== 400) assert(false, `a nonsense allowance (${bad}) is refused`);
}
assert((await sql`SELECT storage_allowance_gb FROM workspaces WHERE id = ${full.wid}`).rows[0].storage_allowance_gb === 200, 'a nonsense allowance is refused and nothing changes');
res = await call(adminUser, { method: 'PATCH', cookie: adminCookie, query: { id: full.uid }, body: { storageAllowanceGb: null } });
assert(res.statusCode === 200 && (await sql`SELECT storage_allowance_gb FROM workspaces WHERE id = ${full.wid}`).rows[0].storage_allowance_gb === null, 'empty puts the business back on the default');
res = await call(adminUser, { method: 'PATCH', cookie: roomy.cookie, query: { id: full.uid }, body: { storageAllowanceGb: 9000 } });
assert([401, 403, 404].includes(res.statusCode) && (await sql`SELECT storage_allowance_gb FROM workspaces WHERE id = ${full.wid}`).rows[0].storage_allowance_gb === null, 'an ordinary owner cannot change an allowance');
await sql`INSERT INTO workspace_storage (workspace_id, measured_at, scan_cursor, scan_bytes, scan_files) VALUES (${roomy.wid}, NULL, 'c9', ${7 * GB}, 70)
  ON CONFLICT (workspace_id) DO UPDATE SET bytes = 0, files = 0, measured_at = NULL, scan_cursor = 'c9', scan_bytes = EXCLUDED.scan_bytes, scan_files = 70`;
res = await call(adminUsers, { method: 'GET', cookie: adminCookie, query: { q: `storage-roomy-${S}` } });
const counting = (res.body?.users || []).find((u) => u.id === roomy.uid);
assert(counting?.workspace?.storage?.usedBytes === 7 * GB && counting.workspace.storage.files === 70, 'a business whose first read is still in progress shows the count so far');
res = await call(adminUsers, { method: 'GET', cookie: adminCookie, query: { q: `storage-full-${S}` } });
const listed = (res.body?.users || []).find((u) => u.id === full.uid);
assert(listed?.workspace?.storage?.usedBytes === 50 * GB && listed.workspace.storage.allowanceGb === 50 && listed.workspace.storage.custom === false, 'the admin user list shows usage and allowance');
const adminPage = readFileSync(path.join(ROOT, 'src/features/admin/AdminPage.jsx'), 'utf8');
assert(/<StorageLine storage=\{user\.workspace\.storage\}\/>/.test(adminPage) && /Set storage allowance/.test(adminPage) && /storageAllowanceGb:/.test(adminPage), 'the admin screen shows the line and the button');

await sql`DELETE FROM users WHERE id = ANY(${[a.uid, b.uid, big.uid, small.uid, full.uid, roomy.uid, admin]})`;
console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
