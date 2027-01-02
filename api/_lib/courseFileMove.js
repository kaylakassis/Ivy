// Moves the files of course lessons to new storage addresses.
//
// Why. Until members were given expiring links (api/_lib/courseMedia.js),
// every member who opened a lesson was handed the storage address of its
// video, audio, images, attachments and PDF. Those addresses never expire,
// so the people who have them can still use them. Giving each file a new
// address, which only the server and the owner's editor ever see, is what
// ends that. The old address stops working when the nightly storage
// clean-up (api/cron/blob-prune.js) removes the file nobody refers to any
// more; nothing is deleted here.
//
// What it does, per lesson (deleted lessons included: their files are
// still in storage): copies each file inside storage to
// ws/<business id>/course/<random>/<same file name>, then points the
// lesson at the copy. A file that already lives under course/<random>/
// has been moved and is left alone, so a second run finds nothing to do.
// A lesson edited between the read and the write is left as it is and
// reported; run it again for those.
//
// Used by scripts/rehome-course-files.mjs. The copy and the look-up of a
// file's type are passed in, so tests run it without storage.
import crypto from 'node:crypto';
import { sql } from './db.js';
import { isOwnBlobUrl, blobPathnameForWorkspace } from './blobScope.js';

const MOVED_RE = /^ws\/[0-9a-f-]{36}\/course\/[0-9a-f]{24}\//i;
const BATCH = 200;

function pathnameOf(url) {
  try { return decodeURIComponent(new URL(url).pathname).replace(/^\/+/, ''); } catch { return ''; }
}

// 'move' | 'moved' (already done) | 'foreign' (not a file of this business
// in Ivy's storage: never touched).
export function courseFileState(url, workspaceId, { legacyPdf = false } = {}) {
  const s = String(url || '');
  if (!s || !isOwnBlobUrl(s)) return 'foreign';
  const pathname = pathnameOf(s);
  if (!pathname || pathname.split('/').some((seg) => seg === '..' || seg === '')) return 'foreign';
  if (blobPathnameForWorkspace(s, workspaceId)) return MOVED_RE.test(pathname) ? 'moved' : 'move';
  // Lesson PDFs uploaded by iPhone builds from before folders existed sit
  // outside every ws/ and user/ folder (see lessonPdfUrl).
  if (legacyPdf && !/^(?:ws|user)(?:\/|$)/.test(pathname)) return 'move';
  return 'foreign';
}

export function newCoursePathname(url, workspaceId) {
  const last = pathnameOf(url).split('/').pop() || 'file';
  const name = last.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '').slice(-120) || 'file';
  return `ws/${workspaceId}/course/${crypto.randomBytes(12).toString('hex')}/${name}`;
}

// copyFile(fromUrl, toPathname) -> new url. Returns the totals.
//
// In pieces (the Admin button, api/_lib/opsJobs.js): `deadline` is a clock
// time in milliseconds. Once it has passed, the run stops after the lesson
// it is on and puts that lesson's id in `nextCursor`; pass it back as
// `afterId` to carry on. `nextCursor` is null when every lesson was read.
// At least one lesson is always done, so a run always moves forward.
export async function rehomeCourseFiles({ apply = false, workspaceId = null, copyFile, log = () => {}, afterId = null, deadline = null } = {}) {
  if (apply && typeof copyFile !== 'function') throw new Error('copyFile is required with apply');
  const total = { lessons: 0, lessonsToMove: 0, files: 0, alreadyMoved: 0, foreign: 0, copied: 0, lessonsMoved: 0, changedMeanwhile: 0, failed: 0, nextCursor: null };
  const timeUp = () => deadline && Date.now() >= deadline;
  // business + old address -> new address. A file two lessons of one
  // business share is copied once; the same address in two businesses
  // (possible for PDFs from before folders) gets a copy in each one's folder.
  const copies = new Map();
  let cursor = afterId || null;
  for (;;) {
    const { rows } = await sql.query(
      `SELECT id, workspace_id, type, file_url, media_url, images, attachments
         FROM program_items
        WHERE ($1::uuid IS NULL OR workspace_id = $1::uuid) AND ($2::uuid IS NULL OR id > $2::uuid)
        ORDER BY id LIMIT ${BATCH}`,
      [workspaceId, cursor],
    );
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    for (const row of rows) {
      // Checked before a lesson, never in the middle of one, and never
      // before the first: the lesson last finished is where to carry on.
      if (total.lessons > 0 && timeUp()) return total;
      total.nextCursor = row.id;
      total.lessons++;
      const wid = String(row.workspace_id);
      const refs = [];
      if (row.file_url) refs.push({ url: row.file_url, legacyPdf: true });
      if (row.media_url) refs.push({ url: row.media_url });
      for (const f of Array.isArray(row.images) ? row.images : []) if (f?.url) refs.push({ url: f.url });
      for (const f of Array.isArray(row.attachments) ? row.attachments : []) if (f?.url) refs.push({ url: f.url });
      const todo = [];
      for (const ref of refs) {
        const state = courseFileState(ref.url, wid, ref);
        if (state === 'moved') total.alreadyMoved++;
        else if (state === 'foreign') { total.foreign++; log(`  lesson ${row.id}: left alone, not a file of this business in Ivy's storage`); }
        else if (!todo.includes(ref.url)) todo.push(ref.url);
      }
      if (!todo.length) continue;
      total.lessonsToMove++; total.files += todo.length;
      if (!apply) { log(`  lesson ${row.id}: ${todo.length} file(s) to move`); continue; }
      try {
        for (const url of todo) {
          if (copies.has(`${wid} ${url}`)) continue;
          copies.set(`${wid} ${url}`, await copyFile(url, newCoursePathname(url, wid)));
          total.copied++;
        }
        const swap = (u) => copies.get(`${wid} ${u}`) || u;
        const swapList = (list) => (Array.isArray(list) ? list.map((f) => (f?.url ? { ...f, url: swap(f.url) } : f)) : []);
        // Only if the lesson still holds exactly what was read: an edit
        // made in the meantime wins and the lesson is done on the next run.
        const done = await sql.query(
          `UPDATE program_items
              SET file_url = $2, media_url = $3, images = $4::jsonb, attachments = $5::jsonb
            WHERE id = $1 AND file_url IS NOT DISTINCT FROM $6 AND media_url IS NOT DISTINCT FROM $7
              AND images = $8::jsonb AND attachments = $9::jsonb`,
          [row.id, row.file_url ? swap(row.file_url) : null, row.media_url ? swap(row.media_url) : null,
            JSON.stringify(swapList(row.images)), JSON.stringify(swapList(row.attachments)),
            row.file_url, row.media_url, JSON.stringify(Array.isArray(row.images) ? row.images : []), JSON.stringify(Array.isArray(row.attachments) ? row.attachments : [])],
        );
        if (done.rowCount === 1) { total.lessonsMoved++; log(`  lesson ${row.id}: ${todo.length} file(s) moved`); }
        else { total.changedMeanwhile++; log(`  lesson ${row.id}: edited while this ran, left as it is (run again)`); }
      } catch (err) {
        total.failed++;
        log(`  lesson ${row.id}: FAILED, left as it is (${err?.message || err})`);
      }
    }
  }
  total.nextCursor = null;
  return total;
}
