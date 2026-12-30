// Expiring links to the files of a course lesson (uploaded video, audio,
// images, attachments and the lesson PDF).
//
// These files sit in storage at an address that never changes and needs
// no sign-in. Members and sales-page visitors used to be handed that
// address itself, so anyone who had opened a lesson once could keep, and
// pass on, a link that worked for ever: after a refund, after their access
// ended, after the lesson was taken down. Now the storage address stays
// on the server. What a member or visitor gets is a link to
// /api/programs/media?t=<token>, where the token names one lesson and one
// of its files and stops working within a day (LINK_TTL_SECONDS). The endpoint
// (api/programs/media.js) re-reads the lesson and passes the bytes on.
//
// The owner still gets the storage address of their own files: the editor
// sends it back when a lesson is saved, and it is theirs.
//
// Why a signed link and not a sign-in check: a <video> or <img> in the
// iPhone app cannot send the app's sign-in with its request, and a
// sales-page preview has no sign-in at all (same reasoning as
// api/_lib/docFiles.js).
import jwt from 'jsonwebtoken';
import { appUrl } from './tokens.js';

const TYP = 'coursefile';
// A link works for 12 to 24 hours (see signCourseFileToken): long enough
// for a lesson page left open through a working day. The app fetches
// links again every time a course is opened.
export const LINK_TTL_SECONDS = 12 * 60 * 60;
// 'file' (the lesson PDF), 'media' (uploaded video or audio), 'img0'..'img9',
// 'att0'..'att4' (api/_lib/programCourse.js MAX_IMAGES, MAX_ATTACHMENTS).
const SLOT_RE = /^(?:file|media|img\d|att\d)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET not set');
  return s;
}

// The same lesson file gets the same link for a whole period (the period
// is ttlSeconds long), and the link then lasts until the end of the next
// period: between one and two periods in all. It has to be the same link:
// the app fetches the course again while a lesson is open (marking it
// complete does), and a player whose address changes starts the video
// over.
export function signCourseFileToken(itemId, slot, ttlSeconds = LINK_TTL_SECONDS) {
  if (!UUID_RE.test(String(itemId || '')) || !SLOT_RE.test(String(slot || ''))) throw new Error('bad course file token args');
  const period = Math.max(60, Math.min(Math.floor(Number(ttlSeconds)) || LINK_TTL_SECONDS, 7 * 24 * 60 * 60));
  const now = Math.floor(Date.now() / 1000);
  const start = now - (now % period);
  return jwt.sign({ typ: TYP, i: String(itemId), f: slot, iat: start, exp: start + 2 * period }, secret(), { algorithm: 'HS256' });
}

// Returns { itemId, slot } or null (bad signature, expired, wrong shape).
// Never throws.
export function verifyCourseFileToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 2000) return null;
  try {
    const p = jwt.verify(token, secret(), { algorithms: ['HS256'] });
    if (!p || p.typ !== TYP || !UUID_RE.test(String(p.i || '')) || !SLOT_RE.test(String(p.f || ''))) return null;
    return { itemId: String(p.i), slot: p.f };
  } catch {
    return null;
  }
}

// Absolute URL: the iPhone app loads its pages from the device, so a
// relative link would not reach the server.
export function courseFileUrl(itemId, slot, ttlSeconds) {
  try {
    return `${appUrl()}/api/programs/media?t=${encodeURIComponent(signCourseFileToken(itemId, slot, ttlSeconds))}`;
  } catch {
    return null;
  }
}

// The stored address behind one slot of a lesson row, or null.
export function storedCourseFile(row, slot) {
  if (!row || !SLOT_RE.test(String(slot || ''))) return null;
  if (slot === 'file') return row.file_url ? { url: row.file_url, name: row.file_name || 'document.pdf', kind: 'pdf' } : null;
  if (slot === 'media') {
    if (!row.media_url) return null;
    return { url: row.media_url, name: row.media_name || (row.type === 'audio' ? 'audio' : 'video'), kind: row.type === 'audio' ? 'audio' : 'video' };
  }
  const n = Number(slot.slice(3));
  const list = slot.startsWith('img') ? row.images : row.attachments;
  const f = Array.isArray(list) ? list[n] : null;
  if (!f?.url) return null;
  return { url: f.url, name: f.name || (slot.startsWith('img') ? 'Image' : 'File'), kind: slot.startsWith('img') ? 'image' : 'attachment' };
}

// A serialized lesson (api/_lib/programCourse.js serializeLesson) with
// every storage address replaced by an expiring link. Same fields, same
// shapes, so every app version reads it as before. Link-type videos
// (YouTube, Vimeo, Loom) are not files of ours and are left alone.
//
// COURSE_FILE_LINKS=off is the way back without a deploy: members get the
// storage addresses again, as before this existed. It is for one thing
// only, lesson files failing to load or play through the endpoint on the
// live host, and it reopens what this file closes for as long as it is set.
export const courseFileLinksOff = () => String(process.env.COURSE_FILE_LINKS || '').trim().toLowerCase() === 'off';
export function withCourseFileLinks(lesson, ttlSeconds) {
  if (!lesson || !lesson.id || courseFileLinksOff()) return lesson;
  const link = (slot) => courseFileUrl(lesson.id, slot, ttlSeconds);
  return {
    ...lesson,
    fileUrl: lesson.fileUrl ? link('file') : lesson.fileUrl,
    mediaUrl: lesson.mediaUrl ? link('media') : lesson.mediaUrl,
    images: Array.isArray(lesson.images) ? lesson.images.map((f, n) => ({ ...f, url: link(`img${n}`) })) : lesson.images,
    attachments: Array.isArray(lesson.attachments) ? lesson.attachments.map((f, n) => ({ ...f, url: link(`att${n}`) })) : lesson.attachments,
  };
}
