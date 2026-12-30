// POST /api/auth/reset-password  { token, password }
// Verifies the reset token, sets a new password, signs the user in.
import { sql } from '../_lib/db.js';
import {
  hashPassword, signSessionAfter, setSessionCookie, invalidateUserCache, isNativeClient,
} from '../_lib/auth.js';
import { beginMfaStep, hasTwoStep } from '../_lib/mfaEmail.js';
import { validatePassword } from '../_lib/passwordPolicy.js';
import { readBody } from '../_lib/body.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { requireSameOrigin } from '../_lib/security.js';
import { findValidToken, consumeToken, invalidateUserTokens, KIND_RESET } from '../_lib/tokens.js';
import { recordAudit } from '../_lib/audit.js';
import { notifyPasswordChanged } from '../_lib/securityNotify.js';
import { badRequest, methodNotAllowed, ok, serverError, unauthorized } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const { token, password } = await readBody(req);
    const pwCheck = validatePassword(password);
    if (!pwCheck.ok) return badRequest(res, pwCheck.error);

    const ip = getClientIp(req);
    const blocked = await enforce(req, res, [
      { key: `reset:quarter:ip:${ip}`, max: 5, windowSeconds: 15 * 60 },
      { key: `reset:ip:${ip}`, max: 10, windowSeconds: 60 * 60 },
    ]);
    if (blocked) return;

    const valid = await findValidToken({ kind: KIND_RESET, raw: token });
    // A reset link works exactly once. A used link is as dead as an expired
    // one, and the token is burned BEFORE the password changes so two
    // simultaneous submissions cannot both set a password.
    if (!valid || valid.alreadyUsed) return unauthorized(res, 'This reset link is invalid or has expired');
    if (!(await consumeToken(valid.tokenId))) {
      return unauthorized(res, 'This reset link is invalid or has expired');
    }

    const password_hash = await hashPassword(password);
    // Stamp password_changed_at so requireUser invalidates every JWT
    // issued before this moment - defends against an attacker who
    // already stole a session cookie (the password reset itself was
    // a proof-of-email-control, not a proof of session uniqueness).
    // Stamped at NOW() exactly. It used to be a second in the past so the
    // cookie signed below would still validate, which also left alive any
    // session signed in that second; the new cookie is dated just after
    // the stamp instead (signSessionAfter).
    const stamped = await sql`
      UPDATE users SET
        password_hash = ${password_hash},
        password_changed_at = NOW(),
        -- The reset link went to the inbox, so opening it proves the
        -- address. That finishes a confirm-first sign-up that was waiting
        -- on its own link (accounts already confirmed are unchanged).
        email_verified_at = CASE WHEN confirm_required THEN COALESCE(email_verified_at, NOW()) ELSE email_verified_at END,
        confirm_required = FALSE,
        updated_at = NOW()
      WHERE id = ${valid.userId}
      RETURNING password_changed_at
    `;

    // Bust the cached user row so requireUser sees the new
    // password_changed_at immediately — without this, any session
    // running on a warm function instance that has the old row cached
    // would survive for up to the cache TTL after the reset.
    invalidateUserCache(valid.userId);

    // Burn any other live reset tokens for the user.
    await invalidateUserTokens({ userId: valid.userId, kind: KIND_RESET });

    const { rows } = await sql`SELECT id, email, name, created_at, totp_enrolled_at, mfa_email_enabled_at FROM users WHERE id = ${valid.userId}`;
    recordAudit(req, { actor: rows[0], action: 'auth.password_reset', meta: {} });
    // "Your password was changed" security alert. Fire-and-forget.
    notifyPasswordChanged({ userId: valid.userId, ip, userAgent: req.headers['user-agent'] });

    // Control of the inbox proves the email, not the second factor. An
    // account with 2FA enrolled gets the same MFA-pending step as login
    // instead of a session.
    if (hasTwoStep(rows[0])) {
      return ok(res, await beginMfaStep(req, res, rows[0]));
    }

    // Sign them in immediately - they just proved control of the email.
    const sessionToken = signSessionAfter(valid.userId, stamped.rows[0]?.password_changed_at);
    setSessionCookie(res, sessionToken);
    const { totp_enrolled_at: _t, mfa_email_enabled_at: _m, ...user } = rows[0];
    const payload = { user };
    if (isNativeClient(req)) payload.token = sessionToken;
    return ok(res, payload);
  } catch (err) {
    return serverError(res, err);
  }
}
