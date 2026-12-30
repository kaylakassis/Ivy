// GET /api/programs/media?t=<token>
//
// Serves one file of one course lesson (uploaded video or audio, an image,
// an attachment, the lesson PDF) to whoever holds a valid, unexpired link
// minted by api/_lib/courseMedia.js. Members and sales-page visitors get
// these links in place of the file's storage address, which never expires
// and needs no sign-in. The address stays on the server: the bytes are
// read from storage here and passed on, so there is no redirect that
// would reveal it.
//
// Video and audio players read a file in parts. A byte range the player
// asks for is passed to storage as it is and storage's answer (206, with
// its Content-Range) is passed back, so seeking works as it does against
// storage itself. Bytes are passed on only as fast as the player takes
// them, and reading stops when the player goes away.
//
// No cookie or sign-in is read: the token is the credential (see the note
// in api/_lib/courseMedia.js on why).
import { sql } from '../_lib/db.js';
import { verifyCourseFileToken, storedCourseFile } from '../_lib/courseMedia.js';
import { ownBlobUrl, lessonPdfUrl } from '../_lib/programCourse.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { methodNotAllowed, notFound, serverError } from '../_lib/json.js';
import { UPLOAD_KINDS } from './upload-token.js';

// What may be shown in the page. Anything else is sent as a download with
// a neutral type, whatever storage says it is.
const INLINE_TYPES = {
  pdf: new Set(['application/pdf']),
  image: new Set(UPLOAD_KINDS.image.types),
  video: new Set([...UPLOAD_KINDS.video.types, ...UPLOAD_KINDS.audio.types]),
  audio: new Set([...UPLOAD_KINDS.video.types, ...UPLOAD_KINDS.audio.types]),
};
const ATTACHMENT_TYPES = new Set(UPLOAD_KINDS.attachment.types);
const EXPIRED = 'This link has expired. Go back and open the lesson again.';

function safeFilename(name, fallback) {
  const s = String(name || '').replace(/[^A-Za-z0-9._ -]+/g, '-').replace(/^[-. ]+|[-. ]+$/g, '').slice(0, 80);
  return s || fallback;
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
    res.setHeader('Access-Control-Allow-Headers', 'Range');
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, ['GET', 'HEAD']);
  // The iPhone app's pages come from the device itself, so its players and
  // images reach this from another origin.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    // A player asks many times for one video (one request per part).
    const ip = getClientIp(req);
    if (await enforce(req, res, [{ key: `coursefile:ip:${ip}`, max: 3000, windowSeconds: 60 * 60 }])) return;

    const claim = verifyCourseFileToken((req.query.t || '').toString());
    if (!claim) return notFound(res, EXPIRED);

    const { rows } = await sql`
      SELECT i.id, i.workspace_id, i.type, i.file_url, i.file_name, i.media_url, i.media_name, i.images, i.attachments
        FROM program_items i
        JOIN programs p ON p.id = i.program_id
       WHERE i.id = ${claim.itemId} AND i.deleted_at IS NULL AND p.status <> 'archived'
    `;
    const row = rows[0];
    const file = row ? storedCourseFile(row, claim.slot) : null;
    if (!file) return notFound(res, 'File not found');
    // Only a file in this business's own folder of Ivy's storage is ever
    // read (the same rule a lesson is saved under).
    const url = file.kind === 'pdf' ? lessonPdfUrl(file.url, String(row.workspace_id)) : ownBlobUrl(file.url, String(row.workspace_id));
    if (!url) return notFound(res, 'File not found');

    const asked = typeof req.headers?.range === 'string' ? req.headers.range.trim() : '';
    const range = /^bytes=\d*-\d*$/.test(asked) && asked !== 'bytes=-' ? asked : null;
    const gone = new AbortController();
    let finished = false;
    res.on?.('close', () => { if (!finished) gone.abort(); });
    const upstream = await fetch(url, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: { 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) },
      redirect: 'error',
      signal: gone.signal,
    });
    const head = (name) => upstream.headers?.get?.(name) || '';
    if (upstream.status === 416) {
      res.statusCode = 416;
      if (head('content-range')) res.setHeader('Content-Range', head('content-range'));
      return res.end();
    }
    if (upstream.status !== 200 && upstream.status !== 206) return notFound(res, 'File not found');

    const stored = head('content-type').split(';')[0].trim().toLowerCase();
    const inline = file.kind !== 'attachment' && INLINE_TYPES[file.kind].has(file.kind === 'pdf' ? 'application/pdf' : stored);
    const type = file.kind === 'pdf' ? 'application/pdf'
      : inline ? stored
      : (file.kind === 'attachment' && ATTACHMENT_TYPES.has(stored) ? stored : 'application/octet-stream');
    res.statusCode = upstream.status;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeFilename(file.name, file.kind === 'pdf' ? 'document.pdf' : 'file')}"`);
    res.setHeader('Accept-Ranges', 'bytes');
    if (!head('content-encoding') && /^\d+$/.test(head('content-length'))) res.setHeader('Content-Length', head('content-length'));
    if (upstream.status === 206 && head('content-range')) res.setHeader('Content-Range', head('content-range'));
    if (req.method === 'HEAD' || !upstream.body?.getReader) { finished = true; return res.end(); }

    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // Wait for the player when it is slower than storage, so a large
        // video is never held in memory.
        if (res.write(Buffer.from(value)) === false && typeof res.once === 'function') {
          await new Promise((resolve) => {
            const go = () => { res.off?.('drain', go); res.off?.('close', go); resolve(); };
            res.once('drain', go); res.once('close', go);
          });
        }
        if (gone.signal.aborted) break;
      }
    } catch (err) {
      // The player left, or storage dropped the connection part way. The
      // headers are sent already, so there is nothing to answer with; the
      // player asks again from where it stopped.
      if (!gone.signal.aborted) console.error('[course file] stream ended early:', err?.message || err);
    } finally {
      if (gone.signal.aborted) reader.cancel().catch(() => {});
    }
    finished = true;
    return res.end();
  } catch (err) {
    if (err?.name === 'AbortError') { try { res.end(); } catch { /* connection is gone */ } return undefined; }
    return serverError(res, err);
  }
}
