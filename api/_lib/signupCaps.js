// Two caps on opening business accounts, on top of the short-term limits in
// api/auth/signup.js. Both count accounts actually made, not attempts, so a
// real person who mistypes a few times is never caught by them.
//
//   per network address, per day   SIGNUP_IP_DAILY_MAX   (10)
//     One machine could open 5 accounts every 10 minutes, all day. A solo
//     owner opens one. A shared office or a phone network can put several
//     honest people behind one address, which is why this is not lower; if
//     Admin > New sign-ups shows it turning real people away, raise it.
//
//   per inbox, per 30 days         SIGNUP_INBOX_MAX      (3)
//     Dots and "+something" make endless addresses that all land in one
//     inbox (api/_lib/emailCanonical.js). A few accounts for one inbox is
//     normal (a second business, a test account); dozens is someone farming
//     free trials or opening fake businesses.
//
// Setting either to 0 switches it off. Clients (a business's own customers)
// are not counted and not capped.
import { sql } from './db.js';
import { countRecent, recordAttempt } from './rate-limit.js';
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

export const IP_DAILY_MESSAGE = 'Too many new accounts have been created from this network today. Please try again tomorrow, or email hello@joinivy.ai and we will get you set up.';
export const INBOX_LIMIT_MESSAGE = 'This inbox already has several Ivy accounts. Please sign in to one of them, or use a different email address.';

const ipDayKey = (ip) => `signup:ip:day:${ip}`;

// true when this network address has already opened its day's worth.
export async function ipDailyCapReached(ip) {
  const max = ipDailyMax();
  if (!max || !ip) return false;
  const { count } = await countRecent(ipDayKey(ip), DAY_SECONDS);
  return count >= max;
}

// Called once a business account has really been made.
export async function noteBusinessCreated(ip) {
  if (!ip || !ipDailyMax()) return;
  await recordAttempt(ipDayKey(ip));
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
