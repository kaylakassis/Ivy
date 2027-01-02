// POST /api/admin/one-off-jobs  (operators only)
//
// Runs one piece of a one-time job and says where to carry on. The Admin
// page (Readiness > One-time jobs) calls it again and again until `done`.
// The jobs, and why they run here and not from the operator's own machine,
// are in api/_lib/opsJobs.js.
//
//   body  { job: 'saved_cards' | 'course_files', apply: boolean, state }
//           state   omit to start; otherwise the `state` of the answer before
//   200   { job, apply, done, state, totals, notes, summary, clean }
//           totals  the whole run so far
//           notes   lines about particular businesses or lessons, this piece
//           summary closing lines, when done
//           clean   false when the run could not be trusted or something
//                   failed (the summary says what)
//
// apply: false only reads and reports. Nothing here deletes anything, and
// both jobs are safe to run again.
import { requireSameOrigin } from '../_lib/security.js';
import { requireSuperAdmin, getAdminActor } from '../_lib/admin.js';
import { recordAudit } from '../_lib/audit.js';
import { rateLimit } from '../_lib/rate-limit.js';
import { courseFileLinksOff } from '../_lib/courseMedia.js';
import {
  sweepSavedCards, savedCardsSummary, emptyCardTotals,
  moveCourseFiles, courseFilesSummary, emptyCourseTotals, storage,
} from '../_lib/opsJobs.js';
import { methodNotAllowed, badRequest, ok, serverError } from '../_lib/json.js';

// Far inside the function's limit (vercel.json, the longest allowed): the
// time is checked between units of work, and the last unit of a piece can
// be one lesson's large video being copied inside storage.
export const PIECE_MS = 25 * 1000;
const MAX_NOTES = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const count = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
const counts = (given, empty) => Object.fromEntries(Object.keys(empty).map((k) => [k, count(given?.[k])]));

const JOBS = {
  saved_cards: {
    empty: emptyCardTotals,
    summary: savedCardsSummary,
    // The state comes back from the operator's browser: take from it only
    // what has the right shape.
    cursor(raw) {
      if (!raw || !UUID_RE.test(String(raw.workspaceId || ''))) return null;
      const after = typeof raw.afterCustomerId === 'string' && /^[A-Za-z0-9_]{1,120}$/.test(raw.afterCustomerId) ? raw.afterCustomerId : null;
      return { workspaceId: String(raw.workspaceId), afterCustomerId: after, partial: after ? counts(raw.partial, { customers: 0, notFound: 0, cards: 0, alreadyHidden: 0, toHide: 0, hidden: 0, failed: 0 }) : null };
    },
    run: ({ apply, cursor, deadline, log }) => sweepSavedCards({ apply, cursor, deadline, log }),
  },
  course_files: {
    empty: emptyCourseTotals,
    summary: courseFilesSummary,
    cursor: (raw) => (UUID_RE.test(String(raw || '')) ? String(raw) : null),
    // Before anything is read, so a run that cannot work says so at once.
    refuse({ apply }) {
      if (!apply) return null;
      if (courseFileLinksOff()) return 'Lesson links are switched off on this deploy (COURSE_FILE_LINKS is set to off), so members are being given storage addresses. Moving the files now would hand the new addresses out too. Remove that setting, redeploy, then run this.';
      if (!process.env.BLOB_READ_WRITE_TOKEN) return 'File storage is not set up on this deploy (BLOB_READ_WRITE_TOKEN is missing), so nothing can be moved.';
      return null;
    },
    run: ({ apply, cursor, deadline, log }) => moveCourseFiles({
      apply, cursor, deadline, log,
      copyFile: apply ? storage.copier(process.env.BLOB_READ_WRITE_TOKEN) : undefined,
    }),
  },
};

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  if (!(await requireSuperAdmin(req, res))) return;

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const job = JOBS[body.job] && Object.prototype.hasOwnProperty.call(JOBS, body.job) ? JOBS[body.job] : null;
    if (!job) return badRequest(res, 'Unknown job');
    if (typeof body.apply !== 'boolean') return badRequest(res, 'Say whether to apply: true or false');
    const apply = body.apply;

    const actor = await getAdminActor(req);
    // A long run is many pieces; this only stops a loop gone wrong.
    const quota = await rateLimit({ key: `admin:one-off-jobs:${actor?.id || 'unknown'}`, max: 1500, windowSeconds: 60 * 60 });
    if (!quota.allowed) {
      res.setHeader('Retry-After', String(quota.retryAfterSeconds || 600));
      return res.status(429).json({ error: 'Too many requests for one hour. Wait a little, then press the button again: it carries on from the start and skips what is done.' });
    }

    const refusal = job.refuse ? job.refuse({ apply }) : null;
    if (refusal) return res.status(409).json({ error: refusal, code: 'cannot_run' });

    const starting = !body.state;
    const cursor = starting ? null : job.cursor(body.state.cursor);
    // A state with no usable cursor would start again from the top and
    // count everything twice.
    if (!starting && !cursor) return badRequest(res, 'That run cannot be carried on. Start it again.');
    const before = starting ? job.empty() : counts(body.state.totals, job.empty());

    if (starting) {
      await recordAudit(req, { actor, action: 'admin.one_off_job.start', meta: { job: body.job, apply } }).catch(() => {});
    }

    // A shorter piece can be asked for (tests do), never a longer one.
    // 0 means one unit of work per piece.
    const asked = typeof body.pieceMs === 'number' ? body.pieceMs : NaN;
    const pieceMs = Number.isFinite(asked) && asked >= 0 && asked < PIECE_MS ? asked : PIECE_MS;
    const notes = [];
    let dropped = 0;
    const log = (line) => { if (notes.length < MAX_NOTES) notes.push(String(line).trim().slice(0, 300)); else dropped += 1; };
    const piece = await job.run({ apply, cursor, deadline: Date.now() + pieceMs, log });
    if (dropped) notes.push(`(${dropped} more lines not shown)`);

    const totals = job.empty();
    for (const k of Object.keys(totals)) totals[k] = before[k] + count(piece.total[k]);
    const done = !piece.cursor;
    const closing = done ? job.summary(totals, apply) : null;
    if (done) {
      await recordAudit(req, { actor, action: 'admin.one_off_job.done', meta: { job: body.job, apply, clean: closing.clean, totals } }).catch(() => {});
    }

    res.setHeader('Cache-Control', 'no-store');
    return ok(res, {
      job: body.job, apply, done,
      state: done ? null : { cursor: piece.cursor, totals },
      totals, notes,
      summary: closing ? closing.lines : null,
      clean: closing ? closing.clean : null,
    });
  } catch (err) {
    return serverError(res, err);
  }
}
