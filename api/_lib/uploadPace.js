// How many files one account can start uploading in an hour and in a day.
//
// Every upload endpoint already checks the type and the size of each file
// and that it lands in the business's own folder. What none of them had was
// a count: stored files are paid for by the gigabyte, and a signed-in
// account could ask for upload after upload with nothing in the way.
//
//   every upload            120 an hour, 600 a day, per account
//   video and audio         30 an hour, 120 a day, per account (these are
//                           the files of up to 500 MB)
//
// A busy owner building a course or attaching photos stays far below these.
// The count is taken when the browser asks for permission to upload one
// file (the "token" request), which is once per file. The storage service's
// own "upload finished" call is not counted: it carries no session.
//
// This limits how many, not how much. A storage allowance per business in
// gigabytes would need the size of every stored file to be recorded, which
// it is not today.
import { rateLimit, isAdminBypass } from './rate-limit.js';

export const UPLOAD_LIMITS = { perHour: 120, perDay: 600, largePerHour: 30, largePerDay: 120 };
export const UPLOAD_LIMIT_CODE = 'too-many-uploads';
export const UPLOAD_LIMIT_MESSAGE = 'That is a lot of uploads in a short time. Please wait a while and try again.';

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

// true = refused, and a 429 has been sent.
export async function uploadsLimited(req, res, user, { large = false } = {}) {
  if (!user?.id) return false;
  const limits = [
    { key: `uploads:hour:${user.id}`, max: UPLOAD_LIMITS.perHour, windowSeconds: HOUR },
    { key: `uploads:day:${user.id}`, max: UPLOAD_LIMITS.perDay, windowSeconds: DAY },
  ];
  if (large) {
    limits.push(
      { key: `uploads:large:hour:${user.id}`, max: UPLOAD_LIMITS.largePerHour, windowSeconds: HOUR },
      { key: `uploads:large:day:${user.id}`, max: UPLOAD_LIMITS.largePerDay, windowSeconds: DAY },
    );
  }
  if (await isAdminBypass(req)) return false;
  for (const limit of limits) {
    // eslint-disable-next-line no-await-in-loop
    const r = await rateLimit(limit);
    if (!r.allowed) {
      res.setHeader('Retry-After', String(r.retryAfterSeconds));
      res.status(429).json({ error: UPLOAD_LIMIT_MESSAGE, code: UPLOAD_LIMIT_CODE, retryAfterSeconds: r.retryAfterSeconds });
      return true;
    }
  }
  return false;
}
