// SMS helper layer on top of _lib/twilio. Owns:
//   • Phone normalization to E.164 (+CCXXXXXXXXXX)
//   • Compliance suffix on every outbound ("Reply STOP to opt out") so
//     we don't drift out of TCPA / 10DLC requirements
//   • Consent gating - clients with sms_consent_at NULL never receive
//     a non-essential message, full stop. Booking-confirmation /
//     reminder paths must check consent before calling sendBookingSms.
//
// Ivy pays for SMS as part of subscription so owners don't have to
// wire up Twilio themselves. Switching to per-workspace BYO Twilio is
// a future option - keep the API of this module shaped so callers
// only pass workspaceId + recipient details, no token plumbing.
import { sendSms, isTwilioConfigured } from './twilio.js';
import { tryConsumeQuota, dailyCapsFor } from './usageCounters.js';
import { sql } from './db.js';

// TCPA + carrier best practice: avoid SMS outside 8am-9pm local time.
// Booking reminders are transactional (TCPA exempt) and should fire on
// schedule regardless - they pass respectQuietHours: false. Workflow
// SMS actions (marketing/nurture) pass true, gating them to daytime
// in the workspace's IANA timezone. If we have no timezone on file,
// fall back to America/New_York (most US workspaces today).
async function isInQuietHours(workspaceId) {
  if (!workspaceId) return false;
  let tz = 'America/New_York';
  try {
    const r = await sql`
      SELECT timezone FROM calendar_settings
       WHERE workspace_id = ${workspaceId} LIMIT 1
    `;
    if (r.rows[0]?.timezone) tz = r.rows[0].timezone;
  } catch {
    // calendar_settings missing on a brand-new workspace - accept the
    // default and continue. SMS sending is rare on day-zero so any
    // misalignment is short-lived.
  }
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric', hour12: false, timeZone: tz,
    });
    const hour = Number(fmt.format(new Date()));
    if (!Number.isFinite(hour)) return false;
    // 8:00 - 20:59 local is OK; 21:00 - 07:59 is quiet.
    return hour < 8 || hour >= 21;
  } catch {
    return false;
  }
}

// Normalize whatever the user typed to E.164. Strip non-digits, then:
//   • starts with '+' → assume already E.164, keep digits + plus
//   • 10 digits → assume +1 (US/Canada default) - works for the bulk
//                   of our market, can be made smarter per-workspace later
//   • 11 digits starting with 1 → +1XXXXXXXXXX
//   • otherwise return null (caller treats as invalid)
export function normalizePhone(raw, defaultCountry = '+1') {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const hadPlus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  if (!digits) return null;
  if (hadPlus) {
    if (digits.length < 8 || digits.length > 15) return null;
    return '+' + digits;
  }
  if (digits.length === 10) return defaultCountry + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  if (digits.length >= 11 && digits.length <= 15) return '+' + digits;
  return null;
}

// Append the standard opt-out suffix exactly once. Idempotent -
// callers can naïvely add it without worrying about double-tagging.
export function withOptOutSuffix(body) {
  if (!body) return body;
  if (/reply\s+stop/i.test(body)) return body;
  return body.trim() + '\n\nReply STOP to opt out.';
}

// The last 10 digits of a phone number: how a number is matched between a
// client record and an incoming text, whatever format either is in.
export function phoneLast10(raw) {
  const digits = (String(raw || '').match(/\d/g) || []).join('');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

// Remember that this business just texted this number, so the reply can be
// put in the right business's conversation (see sms_outbound_log in
// api/_lib/schema.js). Never fails the send: the text has already gone.
async function noteTextSent(workspaceId, to) {
  const last10 = phoneLast10(to);
  if (!workspaceId || !last10) return;
  try {
    await sql`
      INSERT INTO sms_outbound_log (workspace_id, phone_last10, last_sent_at)
      VALUES (${workspaceId}, ${last10}, NOW())
      ON CONFLICT (workspace_id, phone_last10) DO UPDATE SET last_sent_at = NOW()
    `;
  } catch (err) {
    console.error('[sms] could not note the sent text:', err.message);
  }
}

// Send a message to a client, gated on (1) Twilio configured, (2) phone
// non-empty + normalized, (3) consent timestamp present, (4) workspace
// daily SMS quota not exceeded (§2.8). Returns { ok, reason?, sid? }.
//
// workspaceId is optional for legacy callers; without it, the daily
// cap is skipped. Every NEW caller should pass it so an abusive
// workspace cannot burn through Ivy-paid Twilio credits in a
// single afternoon.
// ── STOP and START texted to Ivy's number ────────────────────────────
// One number serves every business, so a bare STOP blocks texts to that
// phone from all of them: consent is cleared on every client record with
// the number and each is marked stopped (only the person can undo that).
// Each record also remembers whether it had agreed to texts.
export async function recordSmsStop(last10) {
  const r = await sql`
    UPDATE clients SET
      sms_stop_had_consent = CASE WHEN sms_stopped_at IS NULL THEN (sms_consent_at IS NOT NULL) ELSE sms_stop_had_consent END,
      sms_consent_at = NULL,
      sms_stopped_at = NOW()
     WHERE right(regexp_replace(phone, '\\D', '', 'g'), 10) = ${last10}
     RETURNING id`;
  return r.rows.length;
}

// START (or UNSTOP, or YES) undoes a STOP, and nothing more. It lifts the
// block on every record that was stopped, and gives texting back to the
// ones that had agreed to it before the STOP. It used to set consent on
// EVERY client record with the number, in every business, whether or not
// that business had ever been given it: one "Yes" opted a person in
// everywhere.
// Returns how many records were stopped (0 = this was not an opt-in at
// all, e.g. a plain "Yes" answering a question).
export async function recordSmsStart(last10) {
  const r = await sql`
    UPDATE clients SET
      sms_consent_at = CASE WHEN sms_stop_had_consent IS DISTINCT FROM FALSE THEN NOW() ELSE sms_consent_at END,
      sms_stopped_at = NULL,
      sms_stop_had_consent = NULL
     WHERE right(regexp_replace(phone, '\\D', '', 'g'), 10) = ${last10}
       AND sms_stopped_at IS NOT NULL
     RETURNING id`;
  return r.rows.length;
}

// The number a booking's texts may go to, or null for "do not text".
//
// Consent to be texted is given for a number, and it lives on the client
// record next to that number. A booking carries whatever number was typed
// on the public booking form, and the booking is matched to a client
// record by EMAIL. So a booking can name a number nobody agreed to be
// texted on: anyone who knew a consenting client's email could book with
// it and make Ivy text any number they liked.
//
// A booking's texts therefore go only to the number the consent was given
// for: the one on the client record. If the booking names a different
// number, nothing is texted (the emails still go). A booking with no
// number of its own uses the record's, except where the caller only ever
// texted bookings that carry a number (requireBookingPhone): this helper
// narrows who is texted, it never adds anyone.
export function bookingSmsTarget({ bookingPhone, recordPhone, consentAt, stoppedAt = null, requireBookingPhone = false }) {
  if (!consentAt || stoppedAt) return null;
  const onFile = normalizePhone(recordPhone);
  if (!onFile) return null;
  if (!bookingPhone) return requireBookingPhone ? null : onFile;
  return normalizePhone(bookingPhone) === onFile ? onFile : null;
}

// ── Where a business that has not paid yet may text ──────────────────
// Until a business has paid or put a card down (dailyCapsFor), its texts
// go only to numbers in its own country. A free account texting numbers
// abroad, with consent it ticked itself, is how texting gets abused
// (and what costs the most per text). The country is the onboarding
// "where are you based" answer; these are the dialling codes of the
// countries that question offers (src/lib/locations.js). No answer, or a
// country not on the list, counts as +1, the same default normalizePhone
// uses for a number typed without a country code.
const DIAL_CODE = {
  'united states': '1', canada: '1', jamaica: '1', mexico: '52',
  'united kingdom': '44', ireland: '353', australia: '61', 'new zealand': '64',
  germany: '49', france: '33', spain: '34', italy: '39', netherlands: '31',
  brazil: '55', 'south africa': '27', nigeria: '234', india: '91', philippines: '63',
};
export const OTHER_COUNTRY_REASON = 'texting numbers in other countries starts once your plan is active';
async function homeDialCode(workspaceId) {
  try {
    const { rows } = await sql`
      SELECT location_state, location_country FROM workspace_profile
       WHERE workspace_id = ${workspaceId} LIMIT 1
    `;
    if (!rows[0] || rows[0].location_state) return '1';
    return DIAL_CODE[String(rows[0].location_country || '').trim().toLowerCase()] || '1';
  } catch {
    return '1';
  }
}

export async function sendClientSms({ phone, consentAt, body, workspaceId, respectQuietHours = false }) {
  if (!isTwilioConfigured()) return { ok: false, reason: 'twilio not configured' };
  if (!phone) return { ok: false, reason: 'no phone' };
  if (!consentAt) return { ok: false, reason: 'no consent' };

  const to = normalizePhone(phone);
  if (!to) return { ok: false, reason: 'invalid phone' };

  // Quiet hours: marketing-class SMS (workflow actions, broadcasts)
  // must not fire outside 8am-9pm local time. Transactional sends
  // (booking reminders, two-way replies) pass respectQuietHours=false
  // and bypass - TCPA exempts transactional/emergency.
  if (respectQuietHours && await isInQuietHours(workspaceId)) {
    return { ok: false, reason: 'quiet-hours' };
  }

  // Pre-charge the quota counter so two parallel sends can't both
  // pass the check. The counter increments first; if we're over the
  // cap, abort before contacting Twilio. (Slight downside: a Twilio
  // failure still counts against the quota for today - acceptable
  // for cost control.)
  if (workspaceId) {
    // Not paid yet: own country only, and a lower daily cap.
    const caps = await dailyCapsFor(workspaceId);
    if (!caps.paid && !to.startsWith(`+${await homeDialCode(workspaceId)}`)) {
      return { ok: false, reason: OTHER_COUNTRY_REASON };
    }
    const q = await tryConsumeQuota(workspaceId, 'sms', caps.sms);
    if (!q.ok) {
      console.warn(`[sms] workspace ${workspaceId} hit daily cap (${q.count}/${q.cap})`);
      return { ok: false, reason: 'workspace-quota-exceeded' };
    }
  }

  try {
    const r = await sendSms({ to, body: withOptOutSuffix(body) });
    await noteTextSent(workspaceId, to);
    return { ok: true, sid: r.sid, status: r.status };
  } catch (err) {
    return { ok: false, reason: err.message || 'send failed' };
  }
}
