// POST /api/auth/totp/disable   body: { password }
//
// Turns 2FA off. Requires the user's current password to confirm -
// a stolen session cookie can NOT disable 2FA without also knowing
// the password. Clears the secret + backup codes + enrolled_at in
// one UPDATE; once that lands, login.js no longer requires the
// challenge for this user.
//
// Re-enabling later goes through /enroll + /verify like the first
// time. No state is preserved across a disable.
import { sql } from '../../_lib/db.js';
import { requireUser, verifyPassword, invalidateUserCache, refuseImpersonated } from '../../_lib/auth.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { readBody } from '../../_lib/body.js';
import { enforce, getClientIp } from '../../_lib/rate-limit.js';
import { recordAudit } from '../../_lib/audit.js';
import { notifyTwoFactorChanged } from '../../_lib/securityNotify.js';
import { badRequest, methodNotAllowed, ok, serverError, unauthorized } from '../../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (refuseImpersonated(req, res)) return;

    // Rate-limit on password-verify so a stolen-session attacker can't
    // work through passwords on this endpoint. 5 per 15 minutes per user
    // (it was 5 a minute, which is 7,200 guesses a day).
    const blocked = await enforce(req, res, [
      { key: `totp:disable:${user.id}`, max: 5, windowSeconds: 15 * 60 },
    ]);
    if (blocked) return;

    const body = await readBody(req);
    const password = String(body?.password || '');
    if (!password) return badRequest(res, 'Password is required to disable 2FA.');

    // Re-verify the password. Note: we use the bcrypt-stored hash on
    // users.password_hash. Not pulled into requireUser by default,
    // so we re-fetch.
    const { rows } = await sql`
      SELECT password_hash, totp_enrolled_at, mfa_email_enabled_at FROM users WHERE id = ${user.id}
    `;
    const row = rows[0];
    if (!row?.password_hash || !(await verifyPassword(password, row.password_hash))) {
      recordAudit(req, {
        actor: user, targetUserId: user.id,
        action: 'totp.disable.failed',
        meta: { reason: 'wrong_password' },
      });
      return unauthorized(res, 'Wrong password.');
    }

    // Email codes still on → keep the backup codes (they're shared); the
    // account is still 2-step protected.
    const emailStays = !!row.mfa_email_enabled_at;
    if (emailStays) {
      await sql`
        UPDATE users SET
          totp_secret_encrypted            = NULL,
          totp_enrolled_at                 = NULL,
          totp_pending_secret_encrypted    = NULL,
          totp_pending_backup_codes_hashed = NULL,
          updated_at                       = NOW()
         WHERE id = ${user.id}
      `;
    } else {
      await sql`
        UPDATE users SET
          totp_secret_encrypted            = NULL,
          totp_backup_codes_hashed         = NULL,
          totp_enrolled_at                 = NULL,
          totp_pending_secret_encrypted    = NULL,
          totp_pending_backup_codes_hashed = NULL,
          updated_at                       = NOW()
         WHERE id = ${user.id}
      `;
    }

    recordAudit(req, {
      actor: user, targetUserId: user.id,
      action: 'totp.disabled',
      meta: { was_enrolled_at: row.totp_enrolled_at, email_stays: emailStays },
    });
    // "2FA turned off" security alert. Fire-and-forget.
    notifyTwoFactorChanged({ userId: user.id, enabled: false, method: 'totp', stillOn: emailStays, ip: getClientIp(req), userAgent: req.headers['user-agent'] });

    invalidateUserCache(user.id); // /auth/me shows the new 2FA state at once

    return ok(res, { ok: true, enrolled: false });
  } catch (err) {
    return serverError(res, err);
  }
}
