// A ceiling on how fast one signed-in account can CHANGE things.
//
// WHY
//   Most endpoints that change something had no limit of their own (about
//   350 of them). Reading is already watched (activityWatch.js); sending
//   email, texts and assistant replies each have a daily allowance. What was
//   missing is the plain case of a script, or a stuck screen, firing
//   thousands of saves: rows it should not be able to create that fast,
//   and a database doing the work.
//
// WHAT IS COUNTED
//   Every request that passes requireUser and is not a GET (or HEAD or
//   OPTIONS), once per request, per account. requireUser is the one gate
//   every signed-in endpoint goes through (requireSuperAdmin and
//   requireHelper call it), so a new endpoint is covered the day it is
//   written, with no list to keep up to date.
//
// THE LINES
//   240 in a minute and 3,000 in an hour. A person tapping as fast as they
//   can, on two devices, with autosave running, stays far below both; the
//   busiest screen in the app sends a handful of saves a minute. Set
//   API_WRITES_PER_MINUTE / API_WRITES_PER_HOUR to change them ("off" or 0
//   switches that line off).
//
// WHAT HAPPENS
//   Over a line: the request is refused with 429 and a plain message, and
//   nothing is changed. The iPhone app's offline queue treats 429 as "try
//   again later", so a queued change is kept, not lost. One line is written
//   to the audit log (at most once per account per ten minutes) so the
//   hourly operator alert can report it.
//
// SAFETY
//   - Operators, and an operator "viewing as" someone, are never refused.
//   - If the database cannot answer, a per-server count in memory is used,
//     so the limit weakens but does not vanish (same rule as rate-limit.js).
//   - It is a ceiling on pace, not an exact counter: requests that arrive
//     in the same instant can each be counted as under the line, so a burst
//     can pass it by the number of requests in flight at once.
//
// COST
//   One small statement per change, on an index. Reads cost nothing.
import { sql } from './db.js';
import { memRateLimit, isAdminBypass } from './rate-limit.js';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const PACE_CODE = 'too-many-changes';
export const PACE_MESSAGE = 'Too many changes in a short time. Please wait a minute and try again.';
export const PACE_AUDIT_ACTION = 'api.write_limit';
export const DEFAULT_WRITES_PER_MINUTE = 240;
export const DEFAULT_WRITES_PER_HOUR = 3000;

function setting(name, dflt) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return dflt;
  if (String(raw).trim().toLowerCase() === 'off') return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}
export const writesPerMinute = () => setting('API_WRITES_PER_MINUTE', DEFAULT_WRITES_PER_MINUTE);
export const writesPerHour = () => setting('API_WRITES_PER_HOUR', DEFAULT_WRITES_PER_HOUR);

// Counts this change and says whether the account is over a line. One
// statement: count the minute and the hour, and record this change only
// when it is under both, so a refused request does not push the window out.
async function countWrite(key, perMinute, perHour) {
  const minuteAgo = new Date(Date.now() - 60 * 1000).toISOString();
  const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
  // A line that is switched off is compared against a number nothing reaches.
  const maxM = perMinute > 0 ? perMinute : 2147483647;
  const maxH = perHour > 0 ? perHour : 2147483647;
  try {
    const { rows } = await sql`
      WITH recent AS (
        SELECT COUNT(*) FILTER (WHERE attempted_at > ${minuteAgo}::timestamptz)::int AS m,
               COUNT(*)::int AS h
          FROM rate_limits
         WHERE key = ${key}::text AND attempted_at > ${hourAgo}::timestamptz
      ), added AS (
        INSERT INTO rate_limits (key, attempted_at)
        SELECT ${key}::text, NOW()
         WHERE (SELECT m FROM recent) < ${maxM}::int AND (SELECT h FROM recent) < ${maxH}::int
        RETURNING 1
      )
      SELECT (SELECT m FROM recent) AS m, (SELECT h FROM recent) AS h`;
    const { m, h } = rows[0];
    if (h >= maxH) return { over: 'hour', retryAfterSeconds: 600 };
    if (m >= maxM) return { over: 'minute', retryAfterSeconds: 60 };
    return { over: null };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[pace] database unavailable, counting in memory:', err.message);
    if (perMinute > 0 && !memRateLimit({ key, max: perMinute, windowSeconds: 60 }).allowed) {
      return { over: 'minute', retryAfterSeconds: 60 };
    }
    return { over: null };
  }
}

// One audit line per account per ten minutes, not one per refused request:
// a script that keeps hammering must not be able to fill the audit log.
function noteRefusal(req, user, over) {
  if (!memRateLimit({ key: `pace-note:${user.id}`, max: 1, windowSeconds: 600 }).allowed) return;
  // eslint-disable-next-line no-console
  console.warn(`[pace] account ${user.id} is over the per-${over} limit on changes · ${req.method} ${req.url}`);
  import('./audit.js')
    .then(({ recordAudit }) => recordAudit(req, { actor: user, action: PACE_AUDIT_ACTION, meta: { over, method: req.method, path: String(req.url || '').split('?')[0].slice(0, 200) } }))
    .catch(() => { /* the refusal stands without its note */ });
}

// true = the request was refused and a 429 has been sent.
export async function paceWrites(req, res, user, { viewingAs = false } = {}) {
  if (!user?.id || viewingAs) return false;
  const method = String(req?.method || 'GET').toUpperCase();
  if (READS.has(method)) return false;
  // requireUser can run more than once for one request (a helper that asks
  // again); the request is still one change.
  if (req._paceCounted) return false;
  req._paceCounted = true;
  const perMinute = writesPerMinute();
  const perHour = writesPerHour();
  if (perMinute <= 0 && perHour <= 0) return false;
  const verdict = await countWrite(`writes:${user.id}`, perMinute, perHour);
  if (!verdict.over) return false;
  if (await isAdminBypass(req)) return false;
  noteRefusal(req, user, verdict.over);
  res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
  res.status(429).json({
    error: verdict.over === 'hour'
      ? 'Too many changes in the last hour. Please wait a few minutes and try again.'
      : PACE_MESSAGE,
    code: PACE_CODE,
    retryAfterSeconds: verdict.retryAfterSeconds,
  });
  return true;
}
