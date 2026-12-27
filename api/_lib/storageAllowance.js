// A file storage allowance per business.
//
// Uploads were already limited in type, in size per file and in number per
// hour (api/_lib/uploadPace.js). Nothing limited the total: one account
// could keep adding files for months, and stored files are paid for by the
// gigabyte for as long as they exist.
//
// HOW IT IS MEASURED
//   Every upload lands under the business's own folder in the file store
//   (ws/<workspaceId>/, api/_lib/blobScope.js). The store can list a folder
//   with each file's size, so the total is read from the store itself and
//   kept in workspace_storage. It is a cache, never added to or subtracted
//   from, so it cannot drift: when it is stale it is measured again.
//     - under 80% of the allowance: measured at most once a day
//     - 80% or more: measured at most every 10 minutes, so a business near
//       its allowance is refused soon after it crosses, and gets room back
//       soon after it deletes
//   The check runs when the browser asks for permission to upload one file.
//
// IT NEVER HOLDS UP AN UPLOAD FOR LONG
//   One check spends at most about 2.5 seconds reading the store. A folder
//   too big to read in that time is read in pieces: where it got to is
//   saved, and the next check carries on from there. Until a first full
//   read finishes, the business is judged on what has been counted so far,
//   which can only be too low. While a later re-read is under way, the
//   higher of the last full figure and the count so far is used.
//
// WHAT IT DOES NOT COUNT
//   Files outside ws/<id>/: a client's own profile photo (user/<id>/, one
//   small image each) and files uploaded by iPhone app builds from before
//   the folders existed.
//
// SAFETY
//   It fails open. If the store cannot be listed, or anything here throws,
//   the upload is allowed: a storage hiccup must not stop an owner working.
//   After a failed read the store is left alone for five minutes, so an
//   outage costs one slow upload, not every upload.
import { list } from '@vercel/blob';
import { sql } from './db.js';
import { uploadPrefix } from './blobScope.js';
import { isAdminBypass } from './rate-limit.js';

export const DEFAULT_ALLOWANCE_GB = 50;
export const MAX_ALLOWANCE_GB = 10000;
export const STORAGE_FULL_CODE = 'storage-full';
const GB = 1024 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const NEAR_MS = 10 * 60 * 1000;
const NEAR_FRACTION = 0.8;
const PAGE = 1000;
export const MEASURE_BUDGET_MS = 2500;
const BACKOFF_MS = 5 * 60 * 1000;
// When the store last failed to answer. Per server instance, which is
// enough: it only exists to stop every upload waiting on a store that is
// down. Tests reset it.
export const storageBackoff = { until: 0 };

// The default for every business: STORAGE_ALLOWANCE_GB if it is set to a
// sensible number, else 50.
export function defaultAllowanceGb() {
  const n = Number(process.env.STORAGE_ALLOWANCE_GB);
  return Number.isFinite(n) && n >= 1 && n <= MAX_ALLOWANCE_GB ? Math.floor(n) : DEFAULT_ALLOWANCE_GB;
}

export function allowanceGbFor(override) {
  const n = Number(override);
  return override != null && Number.isFinite(n) && n >= 1 && n <= MAX_ALLOWANCE_GB ? Math.floor(n) : defaultAllowanceGb();
}

export function storageFullMessage(allowanceGb) {
  return `Your business has used all ${allowanceGb} GB of its file storage. Delete files you no longer need, or contact support to add more room.`;
}

// Add up one business's folder in the file store, for at most budgetMs,
// starting where an earlier call stopped (resume). done: false means there
// is more to read; pass the result back as resume to carry on.
// Throws only when nothing at all could be read.
export async function measureWorkspace(workspaceId, { listImpl = list, budgetMs = MEASURE_BUDGET_MS, resume = null, clock = Date.now } = {}) {
  const prefix = uploadPrefix(workspaceId);
  let bytes = resume?.cursor ? Number(resume.bytes) || 0 : 0;
  let files = resume?.cursor ? Number(resume.files) || 0 : 0;
  let cursor = resume?.cursor || undefined;
  const started = clock();
  let pages = 0;
  for (;;) {
    const left = budgetMs - (clock() - started);
    if (pages > 0 && left <= 0) return { bytes, files, cursor, done: false };
    let out;
    try {
      out = await listImpl({ prefix, cursor, limit: PAGE, abortSignal: AbortSignal.timeout(Math.max(250, left)) });
    } catch (err) {
      // Keep what earlier pages of this call counted; with none, report it.
      if (pages > 0) return { bytes, files, cursor, done: false };
      throw err;
    }
    pages += 1;
    for (const b of out.blobs || []) {
      bytes += Number(b.size) || 0;
      files += 1;
    }
    cursor = out.cursor;
    if (!out.hasMore || !cursor) return { bytes, files, cursor: null, done: true };
  }
}

// Where a business stands. Reads the store when the stored figure is stale.
// Returns null when there is no such business.
//
//   bytes / files   the figure it is judged on (null: nothing known yet)
//   partial         true while that figure is a count still in progress
//   measuredAt      when the folder was last read to the end
//   measured        this call finished a full read
export async function storageState(workspaceId, { listImpl, now = new Date(), budgetMs = MEASURE_BUDGET_MS, clock = Date.now } = {}) {
  const { rows } = await sql`
    SELECT w.storage_allowance_gb, s.bytes, s.files, s.measured_at, s.scan_cursor, s.scan_bytes, s.scan_files
      FROM workspaces w
      LEFT JOIN workspace_storage s ON s.workspace_id = w.id
     WHERE w.id = ${workspaceId}`;
  if (rows.length === 0) return null;
  const row = rows[0];
  const allowanceGb = allowanceGbFor(row.storage_allowance_gb);
  const allowanceBytes = allowanceGb * GB;
  let full = row.measured_at ? { bytes: Number(row.bytes), files: Number(row.files), at: new Date(row.measured_at) } : null;
  let scan = row.scan_cursor ? { cursor: row.scan_cursor, bytes: Number(row.scan_bytes), files: Number(row.scan_files) } : null;
  const near = full && full.bytes >= allowanceBytes * NEAR_FRACTION;
  const stale = !full || now - full.at >= (near ? NEAR_MS : DAY_MS);
  // The test suites have no file store to list (tests/bootstrap.mjs sets
  // STORAGE_MEASURE=off); a test that passes its own listImpl still reads.
  const mayRead = listImpl ? true : process.env.STORAGE_MEASURE !== 'off' && clock() >= storageBackoff.until;
  let measured = false;
  if (stale && mayRead) {
    try {
      const m = await measureWorkspace(workspaceId, { listImpl: listImpl || list, budgetMs, resume: scan, clock });
      if (m.done) {
        full = { bytes: m.bytes, files: m.files, at: now };
        scan = null;
        measured = true;
        await sql`
          INSERT INTO workspace_storage (workspace_id, bytes, files, measured_at, scan_cursor, scan_bytes, scan_files)
          VALUES (${workspaceId}, ${m.bytes}, ${m.files}, ${now.toISOString()}, NULL, 0, 0)
          ON CONFLICT (workspace_id) DO UPDATE
            SET bytes = EXCLUDED.bytes, files = EXCLUDED.files, measured_at = EXCLUDED.measured_at,
                scan_cursor = NULL, scan_bytes = 0, scan_files = 0`;
      } else {
        scan = { cursor: m.cursor, bytes: m.bytes, files: m.files };
        await sql`
          INSERT INTO workspace_storage (workspace_id, bytes, files, measured_at, scan_cursor, scan_bytes, scan_files)
          VALUES (${workspaceId}, 0, 0, NULL, ${m.cursor}, ${m.bytes}, ${m.files})
          ON CONFLICT (workspace_id) DO UPDATE
            SET scan_cursor = EXCLUDED.scan_cursor, scan_bytes = EXCLUDED.scan_bytes, scan_files = EXCLUDED.scan_files`;
      }
    } catch (err) {
      // Keep whatever is known. A count in progress starts over next time:
      // the place it had reached may be what the store refused.
      if (!listImpl) storageBackoff.until = clock() + BACKOFF_MS;
      if (scan) {
        scan = null;
        await sql`UPDATE workspace_storage SET scan_cursor = NULL, scan_bytes = 0, scan_files = 0 WHERE workspace_id = ${workspaceId}`.catch(() => {});
      }
      console.warn('[storage] could not measure', workspaceId, err?.message || err);
    }
  }
  // Judged on the higher of the last full read and a count in progress.
  const counting = !!scan && (!full || scan.bytes > full.bytes);
  const usage = counting ? scan : full;
  return {
    allowanceGb,
    allowanceBytes,
    bytes: usage ? usage.bytes : null,
    files: usage ? usage.files : null,
    partial: counting,
    measuredAt: full ? full.at : null,
    measured,
    full: !!usage && usage.bytes >= allowanceBytes,
  };
}

// For the upload-permission routes. true = refused, and the answer has been
// sent. Call it after the account and business are known and before a token
// is made.
export async function storageFull(req, res, workspaceId, opts = {}) {
  if (!workspaceId) return false;
  try {
    const state = await storageState(workspaceId, opts);
    if (!state || !state.full) return false;
    if (await isAdminBypass(req)) return false;
    res.status(403).json({
      error: storageFullMessage(state.allowanceGb),
      code: STORAGE_FULL_CODE,
      usedBytes: state.bytes,
      allowanceBytes: state.allowanceBytes,
    });
    return true;
  } catch (err) {
    console.warn('[storage] allowance check skipped', err?.message || err);
    return false;
  }
}
