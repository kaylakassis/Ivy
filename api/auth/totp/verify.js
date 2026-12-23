// POST /api/auth/totp/verify   body: { code }
//
// Confirms the user can read codes from their authenticator app.
// Flips users.totp_enrolled_at = NOW(), which is what the login
// flow checks to decide whether to require a TOTP challenge. Until
// this succeeds, enrollment is "pending" and login is NOT gated.
//
// Used in two places:
//   1. End of the enrollment flow (Account -> Security): a code from the
//      PENDING setup (enroll.js) makes that setup the live one. This is
//      the only moment an existing secret and its backup codes are
//      replaced, and the owner is emailed when it happens.
//   2. Re-confirming a code from the app that is already on.
//
// Rate-limited: 5 attempts per minute per user to slow down a
// brute-force attempt against the 6-digit space (~1M codes).
import { sql } from '../../_lib/db.js';
import { requireUser, invalidateUserCache, refuseImpersonated } from '../../_lib/auth.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { readBody } from '../../_lib/body.js';
import { decrypt } from '../../_lib/secrets.js';
import { base32Decode, verifyTotp } from '../../_lib/totp.js';
import { enforce, getClientIp } from '../../_lib/rate-limit.js';
import { recordAudit } from '../../_lib/audit.js';
import { notifyTwoFactorChanged } from '../../_lib/securityNotify.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (refuseImpersonated(req, res)) return;
    // Only a confirmed email can switch 2-step on (see totp/enroll.js).
    if (!user.email_verified_at) {
      return badRequest(res, 'Confirm your email address first, using the link we emailed you. Then come back and turn this on.');
    }

    // 5 attempts / minute / user. A brute-force from a different IP
    // hits this same cap because we key on user, not IP. 1M codes
    // / 5 per minute = 200k minutes ≈ 138 days to exhaust the space
    // even with continuous attack. Acceptable.
    const blocked = await enforce(req, res, [
      { key: `totp:verify:${user.id}`, max: 5, windowSeconds: 60 },
    ]);
    if (blocked) return;

    const body = await readBody(req);
    const code = String(body?.code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) {
      return badRequest(res, 'Enter the 6-digit code from your authenticator app.');
    }

    // A setup started by enroll.js waits in the pending columns; the live
    // secret is what sign-in uses. Reject if neither exists.
    const { rows } = await sql`
      SELECT totp_secret_encrypted, totp_enrolled_at, mfa_email_enabled_at,
             totp_pending_secret_encrypted, totp_pending_backup_codes_hashed
        FROM users WHERE id = ${user.id}
    `;
    const row = rows[0];
    if (!row?.totp_secret_encrypted && !row?.totp_pending_secret_encrypted) {
      return badRequest(res, "Start enrollment first - your secret isn't on file yet.");
    }
    const matches = (encrypted) => {
      if (!encrypted) return false;
      try { return verifyTotp(base32Decode(decrypt(encrypted)), code, { drift: 1 }); }
      catch (e) {
        // eslint-disable-next-line no-console
        console.error('[totp/verify] decrypt failed for user', user.id, e.message);
        return false;
      }
    };
    const wasEnrolled = !!row.totp_enrolled_at;

    // 1. A code from the PENDING setup: it becomes the live one. Only now
    //    do the old secret and the old backup codes stop working. The
    //    WHERE clause makes sure the setup being confirmed is still the one
    //    on file (a newer setup started meanwhile wins).
    if (matches(row.totp_pending_secret_encrypted)) {
      const promoted = await sql`
        UPDATE users SET
          totp_secret_encrypted            = totp_pending_secret_encrypted,
          totp_backup_codes_hashed         = totp_pending_backup_codes_hashed,
          totp_enrolled_at                 = NOW(),
          totp_pending_secret_encrypted    = NULL,
          totp_pending_backup_codes_hashed = NULL,
          updated_at                       = NOW()
         WHERE id = ${user.id}
           AND totp_pending_secret_encrypted = ${row.totp_pending_secret_encrypted}
        RETURNING id
      `;
      if (promoted.rows.length === 0) {
        return badRequest(res, 'That setup was replaced by a newer one. Start again from Account, Security.');
      }
      // Security alert: 2-step turned on, or the authenticator app on an
      // account that already had one was replaced. Fire-and-forget.
      notifyTwoFactorChanged({
        userId: user.id, enabled: true, method: 'totp', replaced: wasEnrolled,
        ip: getClientIp(req), userAgent: req.headers['user-agent'],
      });
      recordAudit(req, {
        actor: user, targetUserId: user.id,
        action: wasEnrolled ? 'totp.replaced' : 'totp.enroll.completed',
        meta: { email_codes_on: !!row.mfa_email_enabled_at },
      });
      invalidateUserCache(user.id); // /auth/me shows the new 2FA state at once
      return ok(res, { ok: true, enrolled: true, enrolledAt: new Date().toISOString() });
    }

    // 2. A code from the LIVE secret: re-confirming an app that is already
    //    on, or finishing a setup that was started before pending setups
    //    existed (secret on file, not enrolled yet).
    if (!matches(row.totp_secret_encrypted)) {
      recordAudit(req, {
        actor: user, targetUserId: user.id,
        action: 'totp.verify.failed',
        meta: { reason: 'invalid_code' },
      });
      return badRequest(res, "That code didn't match. Double-check your authenticator and try again.");
    }
    if (!wasEnrolled) {
      await sql`
        UPDATE users SET totp_enrolled_at = NOW(), updated_at = NOW()
         WHERE id = ${user.id}
      `;
      // "2FA turned on" security alert (only on the transition). Fire-and-forget.
      notifyTwoFactorChanged({ userId: user.id, enabled: true, method: 'totp', ip: getClientIp(req), userAgent: req.headers['user-agent'] });
    }

    recordAudit(req, {
      actor: user, targetUserId: user.id,
      action: wasEnrolled ? 'totp.verify.success' : 'totp.enroll.completed',
      meta: {},
    });

    invalidateUserCache(user.id); // /auth/me shows the new 2FA state at once

    return ok(res, {
      ok: true,
      enrolled: true,
      // Echo back the timestamp so the UI can immediately reflect
      // the "2FA active" state without a refetch.
      enrolledAt: new Date().toISOString(),
    });
  } catch (err) {
    return serverError(res, err);
  }
}
