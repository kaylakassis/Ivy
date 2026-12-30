// Auth + session helpers.
// JWT stored in an httpOnly cookie; API routes call requireUser(req, res) to gate.

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cookie from 'cookie';
import { watchRead, refuseIfSlowed } from './activityWatch.js';
import { sql } from './db.js';
import { paceWrites } from './requestPace.js';
import { getOrSet as hotCacheGetOrSet, invalidate as hotCacheInvalidate } from './hotCache.js';

const COOKIE = 'ivy_session';
// Stashed admin session while impersonating. Restored by the
// /api/admin/impersonate/stop endpoint. HttpOnly so the impersonated UI
// can't read it.
const IMPERSONATION_BACKUP = 'ivy_admin_session';
const MAX_AGE = 60 * 60 * 24 * 30; // 30 days

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET not set');
  return s;
}

export async function hashPassword(pw) {
  return bcrypt.hash(pw, 10);
}

export async function verifyPassword(pw, hash) {
  return bcrypt.compare(pw, hash);
}

// `expiresIn` (seconds) overrides the default 30-day lifetime. Impersonation
// sessions use IMPERSONATION_MAX_AGE so a leaked "viewing as" token dies
// within the hour instead of living for a month.
export const IMPERSONATION_MAX_AGE = 60 * 60; // 1 hour

// `ims` is when the session was signed, in milliseconds. The standard `iat`
// is in whole seconds, which is too coarse to say whether a session was
// signed just before or just after the account's sessions were ended
// (sessionEnded below).
export function signSession(userId, extraClaims = {}, { expiresIn } = {}) {
  const ttl = Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : MAX_AGE;
  const ims = Number.isFinite(extraClaims.iat) ? extraClaims.iat * 1000 : Date.now();
  return jwt.sign({ sub: userId, ims, ...extraClaims }, secret(), { expiresIn: `${ttl}s`, algorithm: 'HS256' });
}

// When a session was signed, in milliseconds. Sessions from before `ims`
// existed only have `iat`: the start of the second they were signed in.
export function sessionSignedAt(session) {
  if (Number.isFinite(session?.ims)) return session.ims;
  return Number.isFinite(session?.iat) ? session.iat * 1000 : null;
}

// Stateless revocation: true when the session was signed before `stamp`
// (users.password_changed_at, moved to "now" by a password reset, an
// account restore and "Sign out everywhere"). The one rule every place
// that checks a session applies.
export function sessionEnded(session, stamp) {
  if (!stamp) return false;
  const signedAt = sessionSignedAt(session);
  return signedAt !== null && signedAt < new Date(stamp).getTime();
}

// Impersonation is for looking, not for changing the things that lock an
// owner out of their own account or move their money. Handlers for account
// deletion, 2FA changes and payment-provider connections call this right
// after requireUser; it sends a 403 and returns true when the session is an
// admin "viewing as" session (carries `imp`), false otherwise.
export function refuseImpersonated(req, res) {
  const session = readSession(req);
  if (!session?.imp) return false;
  res.status(403).json({ error: 'Not available while impersonating' });
  return true;
}

// Vercel runs all deployments over HTTPS, so secure: always-on. NODE_ENV check
// would silently disable secure for any custom environment that doesn't set it.
const COOKIE_BASE = {
  httpOnly: true,    // Not readable by JavaScript - XSS can't exfil the session.
  secure: true,      // Only sent over HTTPS.
  sameSite: 'lax',   // Blocks cross-site POST/PATCH/DELETE under default rules.
  path: '/',
};

// Helper that lets us set multiple cookies in one response. Vercel's
// res.setHeader('Set-Cookie', ...) overwrites - pass an array for stacking.
function setCookies(res, ...cookies) {
  res.setHeader('Set-Cookie', cookies);
}

export function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', cookie.serialize(COOKIE, token, {
    ...COOKIE_BASE,
    maxAge: MAX_AGE,
  }));
}

export function clearSessionCookie(res) {
  // Clear the session AND any impersonation backup, so logging out while
  // impersonating doesn't leave a stale admin backup cookie behind.
  setCookies(res,
    cookie.serialize(COOKIE, '', { ...COOKIE_BASE, maxAge: 0 }),
    cookie.serialize(IMPERSONATION_BACKUP, '', { ...COOKIE_BASE, maxAge: 0 }),
  );
}

// ── Short-lived MFA challenge token ──────────────────────────────────
// After a correct password, if the user has TOTP enrolled we do NOT issue a
// full session — we issue this 5-minute "mfa pending" token instead. The user
// must clear /api/auth/totp/challenge (a TOTP or backup code) to trade it for
// a real session. The distinct `mfa: 'pending'` claim is rejected by
// readSession() so it can never authenticate a request on its own.
const MFA_COOKIE = 'ivy_mfa';
const MFA_MAX_AGE = 5 * 60; // 5 minutes to enter a code

export function signMfaToken(userId) {
  return jwt.sign({ sub: userId, mfa: 'pending' }, secret(), { expiresIn: `${MFA_MAX_AGE}s`, algorithm: 'HS256' });
}

export function verifyMfaToken(token) {
  if (!token) return null;
  try {
    const p = jwt.verify(token, secret(), { algorithms: ['HS256'] });
    return (p && p.mfa === 'pending' && p.sub) ? p.sub : null;
  } catch { return null; }
}

export function setMfaCookie(res, token) {
  res.setHeader('Set-Cookie', cookie.serialize(MFA_COOKIE, token, { ...COOKIE_BASE, maxAge: MFA_MAX_AGE }));
}

export function clearMfaCookie(res) {
  res.setHeader('Set-Cookie', cookie.serialize(MFA_COOKIE, '', { ...COOKIE_BASE, maxAge: 0 }));
}

// The 2-step challenge's success path: the real session cookie AND the
// cleared mfa cookie in ONE Set-Cookie array. Calling setSessionCookie then
// clearMfaCookie would not work: the second setHeader('Set-Cookie') replaces
// the first, so the browser never got the session and fell back to signed out
// on the next request.
export function setSessionCookieClearingMfa(res, token) {
  setCookies(res,
    cookie.serialize(COOKIE, token, { ...COOKIE_BASE, maxAge: MAX_AGE }),
    cookie.serialize(MFA_COOKIE, '', { ...COOKIE_BASE, maxAge: 0 }),
  );
}

export function readMfaCookie(req) {
  const parsed = cookie.parse(req.headers.cookie || '');
  return parsed[MFA_COOKIE] || null;
}

// Stash the current session under a backup cookie + set a new one for
// the impersonated user. Both written in a single Set-Cookie array.
export function setImpersonationCookies(res, { backupToken, targetToken }) {
  setCookies(res,
    cookie.serialize(IMPERSONATION_BACKUP, backupToken, {
      ...COOKIE_BASE, maxAge: MAX_AGE,
    }),
    cookie.serialize(COOKIE, targetToken, {
      ...COOKIE_BASE, maxAge: MAX_AGE,
    }),
  );
}

// Restore from backup. Returns the backup token (so the caller can
// verify it before believing it). If no backup exists, returns null
// and the caller should treat the request as a no-op.
export function readImpersonationBackup(req) {
  const header = req.headers.cookie || '';
  const parsed = cookie.parse(header);
  return parsed[IMPERSONATION_BACKUP] || null;
}

export function restoreFromImpersonation(res, originalToken) {
  setCookies(res,
    cookie.serialize(IMPERSONATION_BACKUP, '', { ...COOKIE_BASE, maxAge: 0 }),
    cookie.serialize(COOKIE, originalToken, { ...COOKIE_BASE, maxAge: MAX_AGE }),
  );
}

// Source the bearer token from `Authorization: Bearer <jwt>` first, then
// fall back to the HttpOnly session cookie. Native iOS (Capacitor) uses
// the header path because its cross-origin XHR drops SameSite=Lax cookies;
// the web continues to use cookies and never sends Authorization.
function readToken(req) {
  const auth = req.headers.authorization || req.headers.Authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    const t = auth.replace(/^Bearer\s+/i, '').trim();
    if (t) return t;
  }
  const header = req.headers.cookie || '';
  const parsed = cookie.parse(header);
  return parsed[COOKIE] || null;
}

export function readSession(req) {
  const token = readToken(req);
  if (!token) return null;
  try {
    const payload = jwt.verify(token, secret(), { algorithms: ['HS256'] });
    // An MFA-pending token (issued after password, before the 2FA challenge)
    // is NOT a session and must never authenticate a request — otherwise it
    // could be replayed as a Bearer token to bypass the 2FA gate.
    if (payload && payload.mfa === 'pending') return null;
    return payload;
  } catch {
    return null;
  }
}

// True when the request was made by the native iOS/Android Capacitor
// shell, which sets X-Client-Platform on every fetch. Used by login /
// signup / OAuth-callback endpoints to also include the raw JWT in the
// response body so the client can keep it on the device - the cookie
// they'd otherwise rely on doesn't cross the WebView↔API origin gap.
export function isNativeClient(req) {
  const v = req.headers['x-client-platform'] || req.headers['X-Client-Platform'];
  return v === 'ios' || v === 'android';
}

// User-row cache for the auth hot path. requireUser fires on EVERY
// authenticated request — at 100K active users that's millions of
// identical indexed SELECTs/day. A short TTL collapses them while a
// warm function instance lives (~minutes on Vercel).
//
// SECURITY: the cached row carries password_changed_at + deleted_at,
// the two fields that revoke sessions. A naive cache would let a
// reset-password'd or deleted session live for the TTL. We defend two
// ways: (1) the TTL is SHORT (15s) so the worst-case lag is small, and
// (2) every security-critical write — password reset, logout-all,
// account delete/restore — calls invalidateUserCache(userId) so the
// revocation is immediate in practice and the TTL is only a backstop
// for a missed invalidate. The revocation CHECK itself still runs on
// every request against the cached password_changed_at, so even within
// the TTL a session whose iat predates a (cached) password change is
// rejected — the only staleness window is the gap between a password
// change landing in the DB and the cache entry expiring/invalidating.
const USER_ROW_TTL_MS = 15_000;

// Usage-recency stamp throttle. requireUser runs on every authenticated
// request; we only write last_active_at when the (cached) value is older than
// this, so it's ≤1 write / 10 min / active owner even at scale.
const ACTIVITY_STAMP_THROTTLE_MS = 10 * 60 * 1000;

export function invalidateUserCache(userId) {
  if (userId) hotCacheInvalidate(`user:${userId}`);
}

// Ends every session this account has, on every device: a session signed
// before users.password_changed_at is refused everywhere a session is
// checked (requireUser below, liveSessionUserId, the admin and checkout
// checks). Used by "Sign out everywhere" and by account restore. Returns
// the stamp, for signSessionAfter.
export async function endAllSessions(userId) {
  const { rows } = await sql`
    UPDATE users SET password_changed_at = NOW(), updated_at = NOW()
     WHERE id = ${userId}
    RETURNING password_changed_at
  `;
  invalidateUserCache(userId);
  return rows[0]?.password_changed_at || null;
}

// The one session that follows such a stamp in the same request: the
// person who just reset their password or restored their account. The
// stamp is the database's clock and the signing time is this server's; if
// the two differ by a few milliseconds the new session must still count as
// signed after the stamp. (The stamp used to be set a whole second in the
// past for this, which left a copied session from that second alive.)
export function signSessionAfter(userId, stamp) {
  const ms = stamp ? new Date(stamp).getTime() : NaN;
  return signSession(userId, Number.isFinite(ms) ? { ims: Math.max(Date.now(), ms) } : {});
}

// The account a request is signed in as, or null. The same rules as
// requireUser (the account exists, is not deleted, and the session is not
// from before the last password change or "sign out everywhere"), for the
// few public endpoints that only need to know who is asking and must not
// answer 401 themselves.
export async function liveSessionUserId(req) {
  const session = readSession(req);
  if (!session?.sub) return null;
  const { rows } = await sql`SELECT id, deleted_at, password_changed_at FROM users WHERE id = ${session.sub}`;
  const row = rows[0];
  if (!row || row.deleted_at) return null;
  if (sessionEnded(session, row.password_changed_at)) return null;
  return row.id;
}

// True when this session was signed in (password, plus the 2-step code if
// the account has one) within the last `seconds`. Deleting the account and
// adding an authenticator app ask for the password; an iPhone app from
// before that has no field to type it in, so a sign-in this recent is
// accepted in its place. A session copied or left open earlier is not.
export const RECENT_SIGN_IN_SECONDS = 10 * 60;
export function signedInWithin(req, seconds = RECENT_SIGN_IN_SECONDS) {
  const session = readSession(req);
  const signedAt = sessionSignedAt(session);
  if (signedAt === null || session.imp) return false;
  return Date.now() - signedAt <= seconds * 1000;
}

// Returns the current user row, or sends 401 and returns null.
export async function requireUser(req, res) {
  // Lazy import to avoid a circular dep - auth.js is imported very early.
  const { ensureSchemaApplied } = await import('./ensureSchema.js');
  await ensureSchemaApplied();

  const session = readSession(req);
  if (!session?.sub) {
    res.status(401).json({ error: 'Unauthorized' });
    return null;
  }
  const row = await hotCacheGetOrSet(`user:${session.sub}`, USER_ROW_TTL_MS, async () => {
    const { rows } = await sql`
      SELECT id, email, name, created_at, email_verified_at,
             walkthrough_completed_at, user_type, totp_enrolled_at, mfa_email_enabled_at,
             terms_accepted_at, terms_version,
             privacy_version, privacy_accepted_at,
             password_changed_at, deleted_at, last_active_at, ui_prefs, signup_role
      FROM users WHERE id = ${session.sub}
    `;
    // Cache `null` for a genuinely-absent user so a bogus/old session
    // doesn't re-hit the DB every request; getOrSet caches null but not
    // undefined, and an absent row is a stable fact for the TTL.
    return rows[0] || null;
  });
  if (!row) {
    res.status(401).json({ error: 'Unauthorized' });
    return null;
  }
  // Soft-deleted accounts can't sign in. The row hangs around for the
  // 30-day recovery window (db-prune hard-deletes after) so the data
  // isn't immediately gone, but the session is dead the moment the
  // owner clicks Delete. account/delete.js calls invalidateUserCache so
  // this check sees the deletion within ≤15s even on a warm instance.
  if (row.deleted_at) {
    res.status(401).json({ error: 'Account has been deleted' });
    return null;
  }
  // Stateless JWT revocation: a JWT issued before the user's
  // password_changed_at stamp is invalid. Lets reset-password.js
  // force-logout every existing session for that user without a
  // server-side session table (sessionEnded above).
  if (sessionEnded(session, row.password_changed_at)) {
    res.status(401).json({ error: 'Session expired - please sign in again' });
    return null;
  }
  // A ceiling on how fast one account can change things (requestPace.js).
  // Reads are not counted here; the unusual-activity watch below has them.
  if (await paceWrites(req, res, row, { viewingAs: !!session.imp })) return null;
  // Usage-recency stamp (retention). Best-effort, non-blocking, throttled: only
  // write when the (cached) last_active_at is stale. Mutate the cached row in
  // place FIRST so other requests in this 15s cache window don't also fire the
  // write. Clearing dormant_nudge_sent_at here means a returning owner becomes
  // eligible to be re-nudged on a FUTURE dormancy episode.
  const la = row.last_active_at ? new Date(row.last_active_at).getTime() : 0;
  if (Date.now() - la > ACTIVITY_STAMP_THROTTLE_MS) {
    row.last_active_at = new Date().toISOString(); // optimistic; dedupes within the window
    // Which app they were using (the iPhone app marks every request with
    // X-Client-Platform); shown on the admin user profile.
    const platform = isNativeClient(req) ? String(req.headers['x-client-platform'] || req.headers['X-Client-Platform']) : 'web';
    sql`
      UPDATE users
         SET last_active_at = NOW(), dormant_nudge_sent_at = NULL, last_active_platform = ${platform}
       WHERE id = ${row.id}
         AND (last_active_at IS NULL OR last_active_at < NOW() - INTERVAL '10 minutes')
    `.catch(() => sql`
      UPDATE users
         SET last_active_at = NOW(), dormant_nudge_sent_at = NULL
       WHERE id = ${row.id}
         AND (last_active_at IS NULL OR last_active_at < NOW() - INTERVAL '10 minutes')
    `).catch(() => { /* never block auth on the stamp */ });
    // Admin view of the accountability partner: a partner message sent in
    // the last 24 hours counts as followed by a visit. Same throttle as
    // the stamp above, so at most one cheap indexed write per 10 minutes.
    sql`
      UPDATE partner_events SET opened_at = NOW()
       WHERE user_id = ${row.id} AND event = 'sent' AND opened_at IS NULL
         AND created_at > NOW() - INTERVAL '24 hours'
    `.catch(() => { /* tracking only */ });
  }
  // Unusual-activity watch (api/_lib/activityWatch.js): counts how many
  // different pages of data this account reads, and holds an account that
  // is far past normal use to a human pace. Reads only; never a save.
  // An operator "viewing as" this user is told apart by the session's
  // signed `imp` claim, never by anything the browser can add by itself.
  if (refuseIfSlowed(res, await watchRead(req, row, { viewingAs: !!session.imp }))) return null;
  return row;
}

// Ensures a workspace exists for this user; returns its id.
//
// Race-safe: two concurrent first-load requests for the same brand-new
// user (signup + first dashboard hit, or two browser tabs at once)
// both pass the SELECT and race to INSERT. Without protection the
// loser raises a unique-key error and the request 500s. We backstop
// with a partial unique index on (owner_id) WHERE row_count=1 - but
// that's expensive to maintain, so instead we just catch the
// duplicate and re-read. Cheap, correct, no schema change.
//
// Helper-only accounts (someone's assistant, api/_lib/helpers.js) never
// get a workspace minted as a side effect of hitting an owner endpoint
// (Ivy chat, dashboard, billing, onboarding...). We throw a tagged error
// that serverError() turns into a plain 403 instead of a 500. The one
// explicit path to their own business is POST /api/helper/start-business.
export class HelperOnlyError extends Error {
  constructor() {
    super('Helper accounts can only see their own schedule.');
    this.code = 'helper-only';
    this.status = 403;
  }
}

export async function ensureWorkspace(userId) {
  const existing = await sql`SELECT id FROM workspaces WHERE owner_id = ${userId} ORDER BY created_at ASC, id ASC LIMIT 1`;
  if (existing.rows.length > 0) return existing.rows[0].id;
  // Lazy import: helpers.js imports this module.
  const { isHelperUser } = await import('./helpers.js');
  if (await isHelperUser(userId)) throw new HelperOnlyError();
  // A client account never gets a business by touching an owner endpoint
  // (accountKind.js). Starting one is an explicit choice:
  // api/helper/start-business.js.
  const { signupRoleOf, ClientOnlyError } = await import('./accountKind.js');
  if (await signupRoleOf(userId) === 'client') throw new ClientOnlyError();
  try {
    // Insert only if no workspace exists yet. With the unique index on
    // owner_id (schema.js) a parallel insert fails and the catch re-reads;
    // without it (a database that still has old duplicates) the NOT EXISTS
    // guard still narrows the race to almost nothing.
    // Same starting state as signup and helper start-business: no plan and
    // no trial yet. The column defaults ('trialing', 14 days) are from the
    // old no-card trial; relying on them here let a client-portal account
    // that touched any owner endpoint get 14 free days with no card, then
    // do it again with a new account.
    const created = await sql`
      INSERT INTO workspaces (owner_id, subscription_status, trial_ends_at)
      SELECT ${userId}, 'incomplete', NULL
       WHERE NOT EXISTS (SELECT 1 FROM workspaces WHERE owner_id = ${userId})
      RETURNING id
    `;
    if (created.rows.length > 0) return created.rows[0].id;
    const again = await sql`SELECT id FROM workspaces WHERE owner_id = ${userId} ORDER BY created_at ASC, id ASC LIMIT 1`;
    if (again.rows.length > 0) return again.rows[0].id;
    throw new Error('Could not create a workspace');
  } catch (err) {
    // Concurrent request won the INSERT - re-read and return its row.
    const retry = await sql`SELECT id FROM workspaces WHERE owner_id = ${userId} ORDER BY created_at ASC, id ASC LIMIT 1`;
    if (retry.rows.length > 0) return retry.rows[0].id;
    throw err;
  }
}

// Length first: the pattern below takes time that grows with the square of
// the input when it does not match, so a very long "email" used to hold a
// server for seconds. 254 characters is the longest valid address.
export function validEmail(e) {
  return typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

// The one form an account email is stored and looked up in: trimmed and
// lowercased, so "Irene@x.com" and " irene@x.com " are the same account.
// Every path that creates a user or finds one by email goes through this
// (signup, login, password reset, helper invites, admin create, dev login),
// and users has a unique index on LOWER(email) behind it. Gmail dots and
// +aliases are deliberately NOT folded: they are real, distinct addresses
// on most providers. Capped at 254 characters, the longest valid address.
// What iPhone app versions up to 1.0.7 are told after a sign-up. They show
// the words of a refused request on the sign-up screen, and they cannot be
// signed in by the sign-up answer any more (api/auth/signup.js). The same
// words whether or not the address already had an account.
export const OLDER_APP_CHECK_EMAIL_MESSAGE = 'Check your email. We sent a link to confirm your address. Open it, then come back here and choose Sign in.';
export const ACCOUNT_EXISTS_MESSAGE = 'An account with this email already exists. Sign in instead, or reset your password.';
export function normalizeAccountEmail(e) {
  if (typeof e !== 'string') return '';
  return e.trim().toLowerCase().slice(0, 254);
}

// Postgres unique_violation (from either the users.email or the
// LOWER(email) unique index) - lets a signup that lost a race answer with
// the friendly "already exists" message instead of a 500.
export function isUniqueViolation(err) {
  return err?.code === '23505' || /duplicate key|unique constraint/i.test(err?.message || '');
}
