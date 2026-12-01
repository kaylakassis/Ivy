// Admin > New sign-ups: who signed up lately and what looked off about it,
// plus how many sign-up attempts were turned away and why.
//
// Nothing here decides anything. It is a list for a person to read.
//   - where the sign-up came from (the country the network reports)
//   - how long the form was open before it was sent (users.signup_fill_ms,
//     from the same signed page-open time the person check uses)
//   - how many sign-ups of the same kind came from the same network address
//     in the last 30 days. The address itself is not shown: each one gets a
//     short tag, so sign-ups from one place can be seen to belong together.
import crypto from 'node:crypto';
import { sql } from './db.js';

export const REFUSALS = [
  { id: 'script', label: 'Filled in by a script' },
  { id: 'throwaway', label: 'Throwaway inbox' },
  { id: 'undeliverable', label: 'Address that cannot receive mail' },
  { id: 'too_many', label: 'Too many from one network address' },
  { id: 'same_inbox', label: 'One inbox opening several accounts' },
];
// Not a refusal: the mail-server lookup could not be done, so the sign-up
// went ahead unchecked. Counted so a lookup that never works is noticed.
const CHECK_UNKNOWN = 'check_unknown';
const REASONS = new Set([...REFUSALS.map((r) => r.id), CHECK_UNKNOWN]);

export const FAST_FILL_MS = 5000;
export const SAME_ADDRESS_BUSINESSES = 3;
export const SAME_ADDRESS_CLIENTS = 10;
export const SAME_INBOX_ACCOUNTS = 2;
const UNCONFIRMED_AFTER_MS = 24 * 60 * 60 * 1000;
const COUNT_WINDOW_DAYS = 30;
const LIST_MAX = 400;
const FLAGGED_MAX = 2000;

// Turned-away attempts are counted per day and reason. A flood of them must
// not become a flood of database writes, so each server instance adds its
// count up and writes at most once every couple of seconds.
const FLUSH_EVERY_MS = 2000;
let pending = new Map();
let lastFlush = 0;

export async function flushSignupRefusals() {
  const batch = pending; pending = new Map(); lastFlush = Date.now();
  for (const [reason, n] of batch) {
    try {
      await sql`
        INSERT INTO signup_refusals (day, reason, n) VALUES (CURRENT_DATE, ${reason}, ${n})
        ON CONFLICT (day, reason) DO UPDATE SET n = signup_refusals.n + ${n}
      `;
    } catch (e) {
      console.warn('[signup] could not count a turned-away attempt:', e?.message);
    }
  }
}

// Never throws and never holds a sign-up answer up for long.
export async function noteSignupRefusal(reason) {
  if (!REASONS.has(reason)) return;
  pending.set(reason, (pending.get(reason) || 0) + 1);
  if (Date.now() - lastFlush >= FLUSH_EVERY_MS) await flushSignupRefusals();
}

export function addressTag(ip) {
  if (!ip) return null;
  return crypto.createHmac('sha256', process.env.JWT_SECRET || 'ivy-signup-address')
    .update(`signup-address:${ip}`).digest('hex').slice(0, 6).toUpperCase();
}

const PLAN = { incomplete: 'No plan yet', trialing: 'Free trial', active: 'Paying', past_due: 'Payment overdue', cancelled: 'Cancelled', canceled: 'Cancelled' };

// What looked off about one sign-up, in plain words.
export function signupFlags({ kind, fillMs, sameAddress, sameInbox = 0, country, confirmed, createdAt }, now = Date.now()) {
  const flags = [];
  if (fillMs != null && fillMs < FAST_FILL_MS) {
    const s = Math.max(1, Math.round(fillMs / 1000));
    flags.push({ id: 'fast', label: `Form sent ${s} ${s === 1 ? 'second' : 'seconds'} after the page opened` });
  }
  const many = kind === 'client' ? SAME_ADDRESS_CLIENTS : SAME_ADDRESS_BUSINESSES;
  if (sameAddress >= many) {
    flags.push({ id: 'same_address', label: `${sameAddress} ${kind === 'client' ? 'client' : 'business'} sign-ups from the same network address in ${COUNT_WINDOW_DAYS} days` });
  }
  if (kind !== 'client' && sameInbox >= SAME_INBOX_ACCOUNTS) {
    flags.push({ id: 'same_inbox', label: `${sameInbox} business accounts lead to the same inbox (dots or a + in the address)` });
  }
  if (country && country !== 'US') flags.push({ id: 'outside_us', label: `Signed up from outside the US (${country})` });
  if (!confirmed && now - new Date(createdAt).getTime() > UNCONFIRMED_AFTER_MS) {
    flags.push({ id: 'unconfirmed', label: 'Email not confirmed after a day' });
  }
  return flags;
}

export async function newSignups({ days = 7, max = LIST_MAX } = {}) {
  const span = [1, 7, 30].includes(Number(days)) ? Number(days) : 7;
  const now = Date.now();
  // Everyone from the counting window, so "from the same address" means the
  // same thing whichever period is being looked at.
  const { rows } = await sql`
    SELECT u.id, u.email, u.name, u.created_at, u.email_verified_at, u.signup_country, u.signup_role,
           u.signup_fill_ms, u.deleted_at, u.email_canonical,
           w.id AS workspace_id, w.subscription_status, w.risk_hold_at,
           (SELECT la.ip FROM legal_acceptances la
             WHERE la.user_id = u.id AND la.document = 'terms'
             ORDER BY la.accepted_at ASC LIMIT 1) AS ip
      FROM users u
      LEFT JOIN LATERAL (
        SELECT id, subscription_status, risk_hold_at FROM workspaces
         WHERE owner_id = u.id ORDER BY created_at ASC LIMIT 1
      ) w ON TRUE
     WHERE u.created_at > NOW() - (${COUNT_WINDOW_DAYS}::int * INTERVAL '1 day')
       AND COALESCE(u.user_type, '') <> 'super_admin'
     ORDER BY u.created_at DESC
     LIMIT 5000
  `;
  const kindOf = (r) => (r.signup_role === 'client' || (!r.signup_role && !r.workspace_id) ? 'client' : 'business');
  const perAddress = new Map();
  const perInbox = new Map();
  for (const r of rows) {
    // One inbox behind several business accounts (api/_lib/emailCanonical.js).
    if (r.email_canonical && kindOf(r) === 'business') perInbox.set(r.email_canonical, (perInbox.get(r.email_canonical) || 0) + 1);
    if (!r.ip) continue;
    const key = `${kindOf(r)}|${r.ip}`;
    perAddress.set(key, (perAddress.get(key) || 0) + 1);
  }
  const cutoff = now - span * 24 * 60 * 60 * 1000;
  const inSpan = rows.filter((r) => !r.deleted_at && new Date(r.created_at).getTime() > cutoff);
  const list = inSpan.map((r) => {
    const kind = kindOf(r);
    const confirmed = !!r.email_verified_at;
    const sameAddress = r.ip ? perAddress.get(`${kind}|${r.ip}`) || 1 : null;
    const fillMs = r.signup_fill_ms == null ? null : Number(r.signup_fill_ms);
    const sameInbox = kind === 'business' && r.email_canonical ? perInbox.get(r.email_canonical) || 1 : null;
    return {
      id: r.id,
      at: r.created_at,
      name: r.name || null,
      email: r.email,
      kind,
      country: r.signup_country || null,
      fillSeconds: fillMs == null ? null : Math.max(1, Math.round(fillMs / 1000)),
      sameAddress,
      sameInbox,
      addressTag: addressTag(r.ip),
      confirmed,
      plan: kind === 'business' ? (r.risk_hold_at ? 'On hold' : (PLAN[r.subscription_status] || 'No plan yet')) : null,
      flags: signupFlags({ kind, fillMs, sameAddress: sameAddress || 0, sameInbox: sameInbox || 0, country: r.signup_country, confirmed, createdAt: r.created_at }, now),
    };
  });

  // A long period is cut to the newest, but anything marked is always kept:
  // the point of the list is not to miss those.
  const shown = list.filter((r, i) => i < max || r.flags.length).slice(0, Math.max(max, FLAGGED_MAX));

  const turned = (await sql`
    SELECT reason, COALESCE(SUM(n), 0)::int AS n FROM signup_refusals
     WHERE day > CURRENT_DATE - ${span}::int GROUP BY reason
  `).rows;
  const turnedBy = Object.fromEntries(turned.map((t) => [t.reason, t.n]));

  return {
    days: span,
    totals: {
      all: list.length,
      businesses: list.filter((r) => r.kind === 'business').length,
      clients: list.filter((r) => r.kind === 'client').length,
      confirmed: list.filter((r) => r.confirmed).length,
      flagged: list.filter((r) => r.flags.length).length,
    },
    turnedAway: REFUSALS.map((r) => ({ ...r, count: turnedBy[r.id] || 0 })),
    turnedAwayTotal: REFUSALS.reduce((s, r) => s + (turnedBy[r.id] || 0), 0),
    mailCheckSkipped: turnedBy[CHECK_UNKNOWN] || 0,
    signups: shown,
    more: list.length - shown.length,
  };
}
