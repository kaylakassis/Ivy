// POST /api/account/restore  { token }
//
// Counterpart to api/account/delete.js. Lets the owner UNDO a soft-delete
// within the 30-day grace window (before db-prune.js hard-deletes the
// row) using the recovery token we emailed them at deletion time.
//
// What it does, in order:
//   1. Validates the single-use KIND_RECOVER token. Wrong/expired/used → 401.
//   2. Reverses the email mangling delete.js applied
//      ('foo+deleted-<userId>@bar' → 'foo@bar') so the original address is
//      free again. If the address is already taken (rare: another signup
//      grabbed it during the window), we keep the mangled form and just
//      restore - the owner can then change their email from /account.
//   3. Clears deleted_at, burns the token, and ends every session the
//      account had before it was deleted (they would otherwise come back
//      to life with the account).
//   4. Signs the user in by setting the session cookie, so they land in a
//      working app from the email click.
//   5. Fires a "your account was restored" security-style confirmation
//      (best-effort).
//
// An account whose email was NEVER confirmed is restored but nobody is
// signed in (step 4 is skipped). Anyone can make an account on an address
// they do not own and then delete it; the "Keep my account" email goes to
// the real owner of the address, and one click used to sign that person in
// to an account whose password the stranger chose and still knows. Instead
// the address gets a link to choose a new password (the same link "Forgot
// password" sends), which signs them in and locks the stranger out.
//
// Public endpoint: no requireUser. The token is the proof.
import { sql } from '../_lib/db.js';
import {
  signSessionAfter, setSessionCookie, isNativeClient, invalidateUserCache, isUniqueViolation,
} from '../_lib/auth.js';
import { beginMfaStep, hasTwoStep } from '../_lib/mfaEmail.js';
import { readBody } from '../_lib/body.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { requireSameOrigin } from '../_lib/security.js';
import { findValidToken, consumeToken, invalidateUserTokens, createToken, appUrl, KIND_RECOVER, KIND_RESET } from '../_lib/tokens.js';
import { sendEmail, emailShell } from '../_lib/email.js';
import { recordAudit } from '../_lib/audit.js';
import { reportError } from '../_lib/monitoring.js';
import { skipMissedRecurringPeriods } from '../_lib/recurring.js';
import { badRequest, methodNotAllowed, ok, serverError, unauthorized } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;

  try {
    // Cheap rate-limit so a leaked token URL can't be brute-force probed.
    // Token itself is high-entropy; this just bounds noise.
    const ip = getClientIp(req);
    if (await enforce(req, res, [{ key: `restore:ip:${ip}`, max: 20, windowSeconds: 60 * 60 }])) return;

    const { token } = await readBody(req);
    if (typeof token !== 'string' || token.length < 16) {
      return badRequest(res, 'Missing or malformed recovery token.');
    }

    const valid = await findValidToken({ kind: KIND_RECOVER, raw: token });
    if (!valid) {
      return unauthorized(res, 'This recovery link is invalid, already used, or expired.');
    }
    // A used token from a duplicate click (the user clicked twice or an
    // email scanner prefetched) is reported as "already restored" so the
    // page can say so. It never signs anyone in: the recovery email must
    // not double as a permanent passwordless login.
    if (valid.alreadyUsed) {
      const { rows } = await sql`SELECT id, deleted_at FROM users WHERE id = ${valid.userId}`;
      if (rows[0] && rows[0].deleted_at == null) {
        return ok(res, { restored: false, alreadyRestored: true });
      }
      return unauthorized(res, 'This recovery link was used already, but the account is no longer recoverable.');
    }

    // Load the soft-deleted row. requireUser would reject it (deleted_at),
    // but we're operating on a token + raw SQL so we can see it.
    const { rows } = await sql`
      SELECT id, email, name, deleted_at, email_verified_at, totp_enrolled_at, mfa_email_enabled_at FROM users WHERE id = ${valid.userId}
    `;
    const u = rows[0];
    if (!u) {
      // Row already hard-deleted by db-prune (window lapsed). Tell the
      // user clearly so they know the account is unrecoverable.
      return unauthorized(res, 'This account has already been permanently deleted and can no longer be restored.');
    }
    if (u.deleted_at == null) {
      // Already restored some other way. Burn the link; no session.
      await consumeToken(valid.tokenId);
      return ok(res, { restored: false, alreadyRestored: true });
    }

    // Burn the token BEFORE restoring so two submissions of the same link
    // cannot both run (the loser sees false and stops here).
    if (!(await consumeToken(valid.tokenId))) {
      return ok(res, { restored: false, alreadyRestored: true });
    }

    // Reverse the mangle: 'foo+deleted-<userId>@bar' → 'foo@bar'.
    // Built defensively so a row that was never mangled (or was already
    // edited) just stays as-is.
    const restoredEmail = restoreEmail(u.email, u.id);
    let finalEmail = restoredEmail;
    if (restoredEmail !== u.email) {
      // Make sure another account hasn't claimed the original address in
      // the meantime. If it has, keep the mangled form - the owner can
      // update from /account → Profile.
      const clash = await sql`
        SELECT 1 FROM users WHERE LOWER(email) = LOWER(${restoredEmail}) AND id <> ${u.id} LIMIT 1
      `;
      if (clash.rows.length > 0) finalEmail = u.email;
    }

    // The clash check above and this write are not atomic: a signup that
    // takes the address in between trips the unique email index. Keep the
    // mangled form then, exactly as if the clash had been seen first.
    // password_changed_at moves to now: a session from before the deletion
    // (a copy of one, or the one held by whoever deleted the account) does
    // not come back with it.
    const restoreRow = (email) => sql`
      UPDATE users SET
        deleted_at = NULL,
        email = ${email},
        password_changed_at = NOW(),
        updated_at = NOW()
      WHERE id = ${u.id}
      RETURNING password_changed_at
    `;
    let restoredRow;
    try {
      restoredRow = await restoreRow(finalEmail);
    } catch (restoreErr) {
      if (finalEmail === u.email || !isUniqueViolation(restoreErr)) throw restoreErr;
      finalEmail = u.email;
      restoredRow = await restoreRow(finalEmail);
    }
    // Recurring invoices stood still while the account was deleted. Left as
    // they are, the next daily run would mint every missed period at once
    // and charge clients' cards for all of them. Each one is moved on to its
    // next date from today; the missed periods are skipped, not billed.
    try { await skipMissedRecurringPeriods(u.id); } catch (e) {
      console.error('[restore] could not move recurring invoices on:', e.message);
    }
    // Drop the cached (deleted) user row so requireUser sees the
    // restored, non-deleted state on the very next request rather than
    // continuing to 401 for up to the cache TTL.
    invalidateUserCache(u.id);
    // Burn any other live recovery tokens for this user so a second copy
    // of the email (or a leaked one) can't be replayed.
    await invalidateUserTokens({ userId: u.id, kind: KIND_RECOVER });

    recordAudit(req, {
      actor: { id: u.id, email: finalEmail },
      targetUserId: u.id,
      action: 'account.restored',
      meta: { restored_email: finalEmail, was_mangled: finalEmail !== u.email },
    });

    const payload = { restored: true, user: { id: u.id, email: finalEmail, name: u.name } };

    // Never confirmed: restored, but no session (see the top of this file).
    // The address gets a link to choose a new password instead.
    if (!u.email_verified_at) {
      await sendChoosePassword({ userId: u.id, email: finalEmail, name: u.name });
      return ok(res, { ...payload, signedIn: false, passwordReset: true });
    }

    // Best-effort confirmation that we did the restore. Mirrors the style
    // of the security-alert family.
    sendRestoreConfirmation({ email: finalEmail, name: u.name }).catch(() => {});

    // Sign them in so the redirect lands on a working app. A 2FA account
    // gets the code step instead (same as login and password reset).
    if (hasTwoStep(u)) {
      Object.assign(payload, await beginMfaStep(req, res, u));
      return ok(res, payload);
    }
    const sessionToken = signSessionAfter(u.id, restoredRow.rows[0]?.password_changed_at);
    setSessionCookie(res, sessionToken);
    if (isNativeClient(req)) payload.token = sessionToken;
    return ok(res, payload);
  } catch (err) {
    reportError(err, { req });
    return serverError(res, err);
  }
}

// Demangle: strip the '+deleted-<userId>' tag from the local part if present.
function restoreEmail(email, userId) {
  if (!email || typeof email !== 'string') return email;
  const tag = `+deleted-${userId}`;
  const at = email.lastIndexOf('@');
  if (at <= 0) return email;
  const local = email.slice(0, at);
  const domain = email.slice(at);
  if (local.endsWith(tag)) return local.slice(0, -tag.length) + domain;
  return email;
}

// The restore email for an account whose address was never confirmed: the
// account is back, and this link (a normal password reset link) is the way
// in. Best-effort; "Forgot password" on the sign-in page sends another.
const CHOOSE_PASSWORD_TTL_MIN = 60;
async function sendChoosePassword({ userId, email, name }) {
  if (!email) return;
  const fn = (name || '').split(/\s+/)[0] || 'there';
  try {
    const raw = await createToken({ userId, kind: KIND_RESET, ttlMinutes: CHOOSE_PASSWORD_TTL_MIN });
    await sendEmail({
      to: email,
      subject: 'Your Ivy account is restored. Choose a new password to sign in',
      html: emailShell({
        heading: 'One more step',
        preheader: 'Choose a new password to sign in.',
        body: `<p>Hi ${escapeHtml(fn)},</p>
          <p>Your Ivy account is restored and nothing was lost.</p>
          <p>This email address was never confirmed for the account, so to make sure only you can get in, choose a new password before you sign in. Doing so also signs the account out everywhere else.</p>
          <p>This link works for ${CHOOSE_PASSWORD_TTL_MIN} minutes. After that, use "Forgot password" on the sign-in page to get a new one.</p>`,
        ctaText: 'Choose a new password',
        ctaUrl: `${appUrl()}/reset-password?token=${encodeURIComponent(raw)}`,
        footer: 'If you did not ask to restore an Ivy account, you can ignore this email.',
      }),
    });
  } catch (err) {
    console.error('[account/restore] choose-password email failed:', err.message);
  }
}

async function sendRestoreConfirmation({ email, name }) {
  if (!email) return;
  const fn = (name || '').split(/\s+/)[0] || 'there';
  try {
    await sendEmail({
      to: email,
      subject: 'Your Ivy account is restored',
      html: emailShell({
        heading: 'Welcome back',
        preheader: `Your account and data are right where you left them.`,
        body: `<p>Hi ${escapeHtml(fn)},</p>
          <p>Your Ivy account is restored. Your clients, bookings, invoices, documents, and history are exactly where you left them. Nothing was lost during the recovery window.</p>
          <p>If you didn't restore your account, change your password right away.</p>`,
        footer: `Glad you're back.<br/>The Ivy Team`,
      }),
    });
  } catch (err) {
    console.error('[account/restore] confirmation email failed:', err.message);
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
