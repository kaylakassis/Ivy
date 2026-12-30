// Two caps on opening business accounts, on top of the short-term limits in
// api/auth/signup.js.
//
//   per network address, per day   SIGNUP_IP_DAILY_MAX   (10)
//     One machine could start 5 sign-ups every 10 minutes, all day. A solo
//     owner starts one. A shared office or a phone network can put several
//     honest people behind one address, which is why this is not lower; if
//     Admin > New sign-ups shows it turning real people away, raise it.
//
//     What it counts: every business sign-up that gets as far as "check
//     your email", once per email address per network address per day,
//     WHETHER OR NOT an account was made. It used to count only accounts
//     really made, and that told a caller something sign-up otherwise keeps
//     to itself: sitting one below the cap, the next request was refused if
//     the address just tried was new and accepted if it already had an
//     account. Counting by address means a real person who sends the same
//     form again (no email yet, a second tap) still uses one place.
//
//   per inbox, per 30 days         SIGNUP_INBOX_MAX      (3)
//     Dots and "+something" make endless addresses that all land in one
//     inbox (api/_lib/emailCanonical.js). A few accounts for one inbox is
//     normal (a second business, a test account); dozens is someone farming
//     free trials or opening fake businesses. This one counts accounts
//     actually made.
//
// Setting either to 0 switches it off. Clients (a business's own customers)
// are not counted and not capped.
import crypto from 'node:crypto';
import { sql } from './db.js';
import { countRecent, reserveAttempt, releaseAttempt } from './rate-limit.js';
import { canonicalInbox } from './emailCanonical.js';

const DAY_SECONDS = 24 * 60 * 60;
export const INBOX_WINDOW_DAYS = 30;

const setting = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};
export const ipDailyMax = () => setting('SIGNUP_IP_DAILY_MAX', 10);
export const inboxMax = () => setting('SIGNUP_INBOX_MAX', 3);

export const IP_DAILY_MESSAGE = 'Too many sign-ups have come from this network today. Please try again tomorrow, or email hello@joinivy.ai and we will get you set up.';

const ipDayKey = (ip) => `signup:ip:day:${ip}`;
// The address is kept as a fingerprint: this table is a set of counters,
// and most of what is typed into a sign-up form is nobody's account.
const ipSeenKey = (ip, email) => `signup:ip:seen:${ip}:${crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex').slice(0, 32)}`;

// Has this network address already used a place today for this email
// address? Marks it as seen either way. Of several requests for one address
// arriving together, the earliest mark is the one that goes on to count; if
// that cannot be told apart they all count, which errs toward the cap.
async function alreadySeenToday(ip, email) {
  const key = ipSeenKey(ip, email);
  const since = new Date(Date.now() - DAY_SECONDS * 1000).toISOString();
  try {
    const mine = (await sql`INSERT INTO rate_limits (key, attempted_at) VALUES (${key}, NOW()) RETURNING id`).rows[0].id;
    const first = (await sql`
      SELECT id FROM rate_limits
       WHERE key = ${key} AND attempted_at > ${since}
       ORDER BY attempted_at ASC, id ASC LIMIT 1`).rows[0]?.id;
    if (first && first !== mine) {
      await sql`DELETE FROM rate_limits WHERE id = ${mine}`.catch(() => {});
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// One business sign-up that is about to be answered "check your email".
// Takes this email address's place in the network address's day (once per
// address) and says whether the day is already full: { reached: true }
// means refuse. Nothing here looks at whether the address has an account,
// and the caller must not either before calling it.
//   enforce: false   counts but never refuses (the operator).
export async function takeDailySignupPlace(ip, email, { enforce = true } = {}) {
  const max = ipDailyMax();
  if (!max || !ip) return { reached: false };
  const key = ipDayKey(ip);
  // A full day refuses everyone, an address seen earlier included, exactly
  // as it did before.
  if (enforce && (await countRecent(key, DAY_SECONDS)).count >= max) return { reached: true };
  if (await alreadySeenToday(ip, email)) return { reached: false };
  // Place first, count second, so a burst of requests in the same instant
  // cannot all slip under the cap (reserveAttempt in rate-limit.js).
  const hold = await reserveAttempt(key, DAY_SECONDS);
  if (enforce && hold.count > max) {
    await releaseAttempt(key, hold);
    // Not counted, so not seen: a later try must not ride on this mark.
    await sql`DELETE FROM rate_limits WHERE key = ${ipSeenKey(ip, email)}`.catch(() => {});
    return { reached: true };
  }
  return { reached: false };
}

// How many business accounts this inbox has opened lately, whatever the
// spelling of the address. Deleted accounts count: deleting and signing up
// again is the same trick.
export async function inboxAccountsLately(email) {
  const inbox = canonicalInbox(email);
  const { rows } = await sql`
    SELECT COUNT(*)::int AS n FROM users
     WHERE email_canonical = ${inbox}
       AND signup_role IS DISTINCT FROM 'client'
       AND created_at > NOW() - (${INBOX_WINDOW_DAYS}::int * INTERVAL '1 day')
  `;
  return { inbox, count: rows[0]?.n || 0 };
}

export async function inboxCapReached(email) {
  const max = inboxMax();
  if (!max) return { reached: false, inbox: canonicalInbox(email), count: 0 };
  const { inbox, count } = await inboxAccountsLately(email);
  return { reached: count >= max, inbox, count };
}
