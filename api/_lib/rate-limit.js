// Postgres-backed sliding-window rate limiter.
// Counts recent attempts for a key; if under the limit, records a new attempt.
// Cheap to operate at our scale (one statement per limited request).
import { createHash, timingSafeEqual } from 'node:crypto';
import { sql } from './db.js';

export async function rateLimit({ key, max, windowSeconds }) {
  const since = new Date(Date.now() - windowSeconds * 1000).toISOString();
  try {
    // One statement: count the recent attempts and, only when under the
    // limit, record this one. It used to be two round trips to the database
    // on every limited request (a count, then an insert); one statement
    // halves that and leaves no gap between the count and the insert.
    const { rows } = await sql`
      WITH recent AS (
        SELECT COUNT(*)::int AS n
          FROM rate_limits
         WHERE key = ${key}::text AND attempted_at > ${since}::timestamptz
      ), added AS (
        INSERT INTO rate_limits (key, attempted_at)
        SELECT ${key}::text, NOW()
         WHERE (SELECT n FROM recent) < ${max}::int
        RETURNING 1
      )
      SELECT (SELECT n FROM recent) AS n, (SELECT COUNT(*)::int FROM added) AS added
    `;
    const n = rows[0].n;
    if (n >= max) {
      return { allowed: false, count: n, retryAfterSeconds: windowSeconds };
    }
    return { allowed: true, count: n + 1 };
  } catch (err) {
    // The DB-backed limiter must NEVER fail open: a DB blip during a traffic
    // spike is exactly when brute-force / spam protection matters most. Fall
    // back to a per-instance in-memory window so throttling degrades
    // gracefully (best-effort across lambda instances) instead of vanishing.
    console.error('[rate-limit] DB unavailable, using in-memory fallback:', err.message);
    return memRateLimit({ key, max, windowSeconds });
  }
}

// Failure-only counting for sign-in. countRecent says how many times a key
// was recorded in the window and when the oldest of those was (so a
// lock message can say how many minutes remain); recordAttempt adds one.
// Both fall back to the in-memory window if the database is unreachable,
// same as rateLimit above - a DB blip must not disable the lock.
export async function countRecent(key, windowSeconds) {
  const since = new Date(Date.now() - windowSeconds * 1000).toISOString();
  try {
    const { rows } = await sql`
      SELECT COUNT(*)::int AS n, MIN(attempted_at) AS oldest
        FROM rate_limits
       WHERE key = ${key} AND attempted_at > ${since}
    `;
    return { count: rows[0].n, oldestAt: rows[0].oldest ? new Date(rows[0].oldest).getTime() : null };
  } catch {
    const cutoff = Date.now() - windowSeconds * 1000;
    const hits = (memHits.get(key) || []).filter((t) => t > cutoff);
    return { count: hits.length, oldestAt: hits.length ? Math.min(...hits) : null };
  }
}
export async function recordAttempt(key) {
  try { await sql`INSERT INTO rate_limits (key, attempted_at) VALUES (${key}, NOW())`; }
  catch {
    const hits = memHits.get(key) || [];
    hits.push(Date.now());
    if (!memHits.has(key) && memHits.size >= MEM_MAX_KEYS) memHits.delete(memHits.keys().next().value);
    memHits.set(key, hits);
  }
}

// Take a place in the window BEFORE doing the thing being limited, then
// count. countRecent-then-recordAttempt leaves a gap: a burst of parallel
// requests all read the count before any of them has recorded, so all of
// them get through. Here every request records first and counts second,
// so of any number of parallel requests at most `max` can find themselves
// at or under the limit. The caller compares `count` (this attempt
// included) with its limit and, when over, gives the place back with
// releaseAttempt so a refused request does not extend the lock. `oldestAt`
// is the oldest attempt in the window (for "locked for N more minutes").
export async function reserveAttempt(key, windowSeconds) {
  const since = new Date(Date.now() - windowSeconds * 1000).toISOString();
  try {
    const ins = await sql`INSERT INTO rate_limits (key, attempted_at) VALUES (${key}, NOW()) RETURNING id`;
    const { rows } = await sql`
      SELECT COUNT(*)::int AS n, MIN(attempted_at) AS oldest
        FROM rate_limits
       WHERE key = ${key} AND attempted_at > ${since}
    `;
    return { id: ins.rows[0].id, count: rows[0].n, oldestAt: rows[0].oldest ? new Date(rows[0].oldest).getTime() : null };
  } catch {
    const now = Date.now();
    const cutoff = now - windowSeconds * 1000;
    const hits = (memHits.get(key) || []).filter((t) => t > cutoff);
    hits.push(now);
    if (!memHits.has(key) && memHits.size >= MEM_MAX_KEYS) memHits.delete(memHits.keys().next().value);
    memHits.set(key, hits);
    return { id: null, mem: now, count: hits.length, oldestAt: Math.min(...hits) };
  }
}

// Give back a place taken with reserveAttempt (the request was refused, or
// it succeeded and successes do not count).
export async function releaseAttempt(key, reservation) {
  if (!reservation) return;
  if (reservation.id) {
    try { await sql`DELETE FROM rate_limits WHERE id = ${reservation.id} AND key = ${key}`; } catch { /* best effort */ }
    return;
  }
  const hits = memHits.get(key);
  if (!hits) return;
  const i = hits.lastIndexOf(reservation.mem);
  if (i >= 0) hits.splice(i, 1);
}

// "Once, then not again for N seconds", with exactly one winner. Returns
// { claimed: true } to the one caller that may go ahead, and to everyone
// else { claimed: false, waitSeconds, sinceSeconds }. Unlike the counters
// above this is decided by the database for one caller at a time (the
// upsert locks the row), so two requests arriving in the same instant
// cannot both win and cannot both lose. No in-memory fallback: if the
// database cannot be asked this throws, and the caller should not go ahead.
export async function claimCooldown(key, seconds) {
  const won = await sql`
    INSERT INTO cooldowns (key, started_at, until)
    VALUES (${key}, NOW(), NOW() + (${String(seconds)} || ' seconds')::interval)
    ON CONFLICT (key) DO UPDATE
      SET started_at = EXCLUDED.started_at, until = EXCLUDED.until
      WHERE cooldowns.until <= NOW()
    RETURNING key`;
  if (won.rows.length > 0) return { claimed: true };
  const cur = await sql`
    SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (until - NOW()))))::int AS wait,
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - started_at))))::int AS since
      FROM cooldowns WHERE key = ${key}`;
  return { claimed: false, waitSeconds: cur.rows[0]?.wait ?? 1, sinceSeconds: cur.rows[0]?.since ?? 0 };
}

// Give a claim back (what it was guarding did not happen after all).
export async function releaseCooldown(key) {
  try { await sql`DELETE FROM cooldowns WHERE key = ${key}`; } catch { /* it runs out by itself */ }
}

// The keys the failed sign-in counters live under (api/auth/login.js; the
// confirm-email step clears them). Three different prefixes, so nothing
// typed into the email box can spell another counter's key.
//
// The address part is the network, not the single address: an IPv6
// customer is handed a whole /64 (18 billion billion addresses) and can
// send every guess from a different one, so counting per address counted
// nothing. IPv4 addresses are used as they are.
export function loginFailKeys(emailKey, ip) {
  const net = networkOfIp(ip);
  return {
    pairKey: `login:pairfail:${net}|${emailKey}`,
    emailKey: `login:emailfail:${emailKey}`,
    ipKey: `login:ipfail:${net}`,
  };
}

// The unit one internet customer controls: the address itself for IPv4,
// the /64 it sits in for IPv6 ("2001:db8:1:2::/64"). An IPv4 address
// written the IPv6 way (::ffff:203.0.113.7) is that IPv4 address. Anything
// that does not read as an address is returned unchanged.
export function networkOfIp(ip) {
  const s = String(ip || '').trim().toLowerCase().split('%')[0];
  if (!s.includes(':')) return s;
  const mapped = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return mapped[1];
  const halves = s.split('::');
  if (halves.length > 2) return s;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if ([...head, ...tail].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return s;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return s;
  const groups = [...head, ...Array(Math.max(0, missing)).fill('0'), ...tail].map((g) => g.replace(/^0+(?=.)/, ''));
  return `${groups.slice(0, 4).join(':')}::/64`;
}

// A successful sign-in proves the person is who they say they are, so the
// attempts that led up to it should not count against them. Without this,
// signing in on a phone, a laptop and a private window in one hour locked
// the owner out of her own product with the right password.
export async function clearRateLimit(key) {
  try { await sql`DELETE FROM rate_limits WHERE key = ${key}`; } catch { /* best effort */ }
  memHits.delete(key);
}

// Forgive only the most recent attempt for a key (the one this successful
// request just recorded), leaving any genuine failures counted.
export async function forgiveLastAttempt(key) {
  try {
    await sql`
      DELETE FROM rate_limits
       WHERE ctid = (SELECT ctid FROM rate_limits WHERE key = ${key} ORDER BY attempted_at DESC LIMIT 1)
    `;
  } catch { /* best effort */ }
  const hits = memHits.get(key);
  if (hits?.length) hits.pop();
}

// Per-process sliding-window fallback. Bounded so a DB outage can't grow it
// without limit (oldest keys are evicted past MEM_MAX_KEYS).
const memHits = new Map(); // key -> number[] (ms timestamps)
const MEM_MAX_KEYS = 10000;

export function memRateLimit({ key, max, windowSeconds }) {
  const now = Date.now();
  const cutoff = now - windowSeconds * 1000;
  const recent = (memHits.get(key) || []).filter((t) => t > cutoff);
  if (recent.length >= max) {
    memHits.set(key, recent);
    return { allowed: false, count: recent.length, retryAfterSeconds: windowSeconds };
  }
  recent.push(now);
  memHits.set(key, recent);
  if (memHits.size > MEM_MAX_KEYS) {
    // Drop the oldest-inserted keys (Map preserves insertion order).
    for (const k of memHits.keys()) {
      memHits.delete(k);
      if (memHits.size <= MEM_MAX_KEYS) break;
    }
  }
  return { allowed: true, count: recent.length };
}

// Trusted client IP. The leftmost x-forwarded-for entry is NOT safe to
// trust: Vercel appends to a client-supplied XFF, so an attacker can
// prepend a fake IP to dodge per-IP rate limits (login/signup/booking
// spam). Prefer the headers Vercel sets at the edge - clients cannot
// override the x-vercel-* prefix or x-real-ip - and only fall back to the
// LAST x-forwarded-for hop (added by the closest trusted proxy) rather
// than the spoofable first.
export function getClientIp(req) {
  const h = req.headers || {};
  const first = (v) => String(v).split(',')[0].trim();
  if (h['x-vercel-forwarded-for']) return first(h['x-vercel-forwarded-for']);
  if (h['x-real-ip']) return first(h['x-real-ip']);
  const xff = h['x-forwarded-for'];
  if (xff) {
    const parts = String(xff).split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || 'unknown';
}

// Convenience: enforce one or more limits in sequence; sends 429 + returns true if blocked.
//
// Super-admins skip the limiter entirely so manual testing / repeated
// password-reset triggers don't lock them out of their own product.
// Admin auth is detected via x-admin-secret header OR a session belonging
// to an allowlisted email - same paths as requireSuperAdmin.
export async function enforce(req, res, limits) {
  if (await isAdminBypass(req)) return false;

  for (const limit of limits) {
    const r = await rateLimit(limit);
    if (!r.allowed) {
      res.setHeader('Retry-After', String(r.retryAfterSeconds));
      const mins = Math.max(1, Math.ceil(r.retryAfterSeconds / 60));
      res.status(429).json({
        error: mins >= 60
          ? 'Too many attempts. Please wait about an hour and try again.'
          : `Too many attempts. Please wait about ${mins} minute${mins === 1 ? '' : 's'} and try again.`,
        retryAfterSeconds: r.retryAfterSeconds,
      });
      return true;
    }
  }
  return false;
}

// A counter that every visitor of one business shares (its booking page,
// its site form) must never be what refuses a visitor: a handful of
// addresses can use it up and then nobody else gets in. So it is only a
// signal. This counts the request and answers true once the shared number
// has been reached in the window; the caller then tightens what each
// single address may do, or holds back what the counter was protecting,
// and carries on serving everyone else. It does not refuse anything.
export async function sharedLimitReached({ key, max, windowSeconds }) {
  const r = await rateLimit({ key, max, windowSeconds });
  return !r.allowed;
}

// Lazy import to avoid the rate limiter pulling in admin.js (which
// imports auth.js → rate-limit.js circular).
export async function isAdminBypass(req) {
  try {
    const secret = process.env.ADMIN_SECRET;
    const provided = req?.headers?.['x-admin-secret'];
    if (secret && typeof provided === 'string' && secretsMatch(provided, secret)) return true;
    const { isSuperAdminBySession } = await import('./admin.js');
    return await isSuperAdminBySession(req);
  } catch {
    return false;
  }
}

// Constant-time secret compare, same as admin.js's secretsMatch (copied
// rather than imported to preserve the lazy-import decoupling above). Hash
// both sides to a fixed 32 bytes first so timingSafeEqual gets equal-length
// buffers and the comparison never leaks length or content via early-exit
// timing - a plain === here let an attacker recover ADMIN_SECRET byte-by-
// byte against the very endpoint the limiter protects.
function secretsMatch(provided, expected) {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
