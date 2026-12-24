// POST /api/auth/totp/challenge   body: { code, mfaToken? }
//
// The SECOND factor of login. After /api/auth/login accepts the password for a
// user with 2-step verification on (authenticator app and/or email codes), it
// issues a 5-minute "mfa-pending" token (an httpOnly cookie on web, `mfaToken`
// in the body for native) INSTEAD of a session. This endpoint trades that
// token + a correct 6-digit code (from the app, or emailed by
// api/auth/mfa/send-code) or an unused backup code for a real session.
// readSession() refuses the mfa-pending token as a session, so it can't be
// replayed to skip this step.
import { sql, warmupDb, isConnectionError } from '../../_lib/db.js';
import {
  verifyMfaToken, readMfaCookie, clearMfaCookie,
  signSession, setSessionCookieClearingMfa, isNativeClient,
} from '../../_lib/auth.js';
import { emailIsSuperAdmin } from '../../_lib/admin.js';
import { readBody } from '../../_lib/body.js';
import { decrypt } from '../../_lib/secrets.js';
import { base32Decode, matchTotpStep, totpSecretKey, hashBackupCode } from '../../_lib/totp.js';
import { enforce, getClientIp, isAdminBypass, reserveAttempt, releaseAttempt } from '../../_lib/rate-limit.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { recordAudit } from '../../_lib/audit.js';
import { maybeNotifyNewSignIn } from '../../_lib/securityNotify.js';
import { verifyEmailCode, emailCodeError, hasTwoStep } from '../../_lib/mfaEmail.js';
import { badRequest, methodNotAllowed, ok, serverError, serviceUnavailable, unauthorized } from '../../_lib/json.js';

// Wrong 6-digit codes allowed per account in any 24 hours. Five tries a
// minute on its own is 7,200 guesses a day at a code that has three valid
// values at any moment: about a 1 in 50 chance per day for someone who
// already has the password. Twenty a day makes that about 1 in 17,000.
// Backup codes are not capped by this (they are long random strings, not
// six digits), so the owner can always still get in with one.
export const MFA_WRONG_CODES_PER_DAY = 20;
const DAY_SECONDS = 24 * 60 * 60;

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  // The place this attempt holds in the day's count of wrong codes. Given
  // back when the code is right, or when the request ends without a code
  // having been judged.
  let dayKey = null;
  let dayHold = null;
  let judged = false;
  try {
    await warmupDb();
    const body = await readBody(req);
    // Web sends the mfa token via the httpOnly cookie; native sends it in the body.
    const mfaToken = readMfaCookie(req) || (typeof body?.mfaToken === 'string' ? body.mfaToken : null);
    const userId = verifyMfaToken(mfaToken);
    if (!userId) {
      clearMfaCookie(res);
      return unauthorized(res, 'Your sign-in step expired. Please enter your password again.');
    }

    // 5 attempts per 15 minutes per user, same posture as totp/verify. Keyed
    // on the user (not IP) so a distributed brute-force still hits one cap.
    // Plus a per-IP ceiling so one machine can't work through many accounts.
    const blocked = await enforce(req, res, [
      { key: `totp:challenge:${userId}`, max: 5, windowSeconds: 15 * 60 },
      { key: `mfa:challenge:ip:${getClientIp(req)}`, max: 30, windowSeconds: 600 },
    ]);
    if (blocked) return;

    const code = String(body?.code || '').replace(/\s+/g, '');
    if (!code) return badRequest(res, 'Enter your 6-digit code, or a backup code.');

    const { rows } = await sql`
      SELECT id, email, name, created_at, email_verified_at, user_type,
             totp_secret_encrypted, totp_backup_codes_hashed, totp_enrolled_at,
             mfa_email_enabled_at
        FROM users WHERE id = ${userId} AND deleted_at IS NULL
    `;
    const user = rows[0];
    const totpOn = !!(user?.totp_enrolled_at && user?.totp_secret_encrypted);
    if (!user || !hasTwoStep(user) || (user.totp_enrolled_at && !totpOn && !user.mfa_email_enabled_at)) {
      // Enrollment vanished between login and challenge — refuse rather than
      // silently issuing a session without a real second factor.
      clearMfaCookie(res);
      return unauthorized(res, 'Two-factor is not set up on this account.');
    }

    let passed = false;
    let usedBackup = false;
    let via = null;
    let emailFail = null;
    let reused = false;

    if (/^\d{6}$/.test(code)) {
      // The daily ceiling on wrong codes. The place is taken BEFORE the
      // code is checked, so a burst of parallel guesses cannot all get in
      // under it (see reserveAttempt).
      if (!(await isAdminBypass(req))) {
        dayKey = `mfa:wrong:day:${userId}`;
        dayHold = await reserveAttempt(dayKey, DAY_SECONDS);
        if (dayHold.count > MFA_WRONG_CODES_PER_DAY) {
          await releaseAttempt(dayKey, dayHold);
          dayHold = null;
          recordAudit(req, { actor: user, targetUserId: userId, action: 'auth.mfa_failed', meta: { reason: 'daily_limit' } });
          res.setHeader('Retry-After', String(60 * 60));
          return res.status(429).json({
            error: 'Too many wrong codes. For your security, codes are paused on this account for up to 24 hours. You can still sign in with a backup code.',
            locked: true,
          });
        }
      }
      // Authenticator app first, then the emailed code.
      if (totpOn) {
        let secretBuf = null;
        try { secretBuf = base32Decode(decrypt(user.totp_secret_encrypted)); }
        catch (e) {
          console.error('[totp/challenge] decrypt failed for user', userId, e.message);
          if (!user.mfa_email_enabled_at) {
            return serverError(res, new Error('Could not read your 2FA secret. Re-enroll from Account → Security.'));
          }
        }
        const step = secretBuf ? matchTotpStep(secretBuf, code, { drift: 1 }) : null;
        if (step !== null) {
          // Each code works once. Only the request that moves the stored
          // step forward wins, so the same code sent twice (a replay, or
          // two requests at once) signs in once.
          // The stored step counts only for the authenticator it was used
          // with: after a move to a new app, its first code is a new code
          // even inside the same half minute.
          const key = totpSecretKey(secretBuf);
          const won = await sql`
            UPDATE users SET totp_last_step = ${step}, totp_last_step_key = ${key}
             WHERE id = ${userId}
               AND (totp_last_step IS NULL OR totp_last_step < ${step}
                    OR totp_last_step_key IS DISTINCT FROM ${key})
            RETURNING id`;
          if (won.rows.length > 0) { passed = true; via = 'totp'; }
          else reused = true;
        }
      }
      if (!passed && user.mfa_email_enabled_at) {
        const r = await verifyEmailCode({ userId, purpose: 'login', code });
        if (r.ok) { passed = true; via = 'email'; }
        else emailFail = r.reason;
      }
    } else {
      // Backup-code path: stored as sha256 hashes with a used_at marker;
      // consume the first unused match (single-use).
      const wanted = hashBackupCode(code);
      const list = Array.isArray(user.totp_backup_codes_hashed) ? user.totp_backup_codes_hashed : [];
      const idx = list.findIndex((c) => c && c.hash === wanted && !c.used_at);
      if (idx >= 0) {
        // Burn it in ONE conditional write: only the request that flips
        // this entry's used_at from null wins. Two sign-ins sending the
        // same code at once used to both pass (each read the list before
        // either wrote), and a failed write still let the code through.
        const won = await sql`
          UPDATE users
             SET totp_backup_codes_hashed = jsonb_set(totp_backup_codes_hashed, ARRAY[${String(idx)}, 'used_at'], to_jsonb(${new Date().toISOString()}::text)),
                 updated_at = NOW()
           WHERE id = ${userId}
             AND totp_backup_codes_hashed -> ${idx}::int ->> 'hash' = ${wanted}
             AND (totp_backup_codes_hashed -> ${idx}::int ->> 'used_at') IS NULL
          RETURNING id`;
        if (won.rows.length > 0) {
          passed = true;
          usedBackup = true;
          via = 'backup';
        }
      }
    }

    judged = true;
    if (!passed) {
      recordAudit(req, { actor: user, targetUserId: userId, action: 'auth.mfa_failed', meta: reused ? { reason: 'code_reused' } : (emailFail ? { email: emailFail } : {}) });
      if (reused) return unauthorized(res, 'That code has already been used. Wait for your app to show a new one, then try again.');
      // Email-only accounts get the specific reason (expired, too many tries);
      // with an app on too, a mistyped app code reads the same as before.
      if (emailFail && !totpOn && emailFail !== 'wrong') return unauthorized(res, emailCodeError(emailFail));
      return unauthorized(res, "That code didn't match. Try again, or use a backup code.");
    }

    // A right code does not count toward the day's wrong ones.
    await releaseAttempt(dayKey, dayHold);
    dayHold = null;

    // Second factor cleared → issue the real session and drop the mfa token.
    const token = signSession(userId);
    setSessionCookieClearingMfa(res, token); // one Set-Cookie array (see auth.js)
    await sql`UPDATE users SET last_login_at = NOW() WHERE id = ${userId}`
      .catch((e) => console.warn('[totp/challenge] last_login_at stamp failed:', e.message));
    maybeNotifyNewSignIn({ userId, ip: getClientIp(req), userAgent: req.headers['user-agent'] });
    recordAudit(req, { actor: user, action: 'auth.login', meta: { mfa: true, backup: usedBackup, via, platform: isNativeClient(req) ? String(req.headers['x-client-platform']) : 'web' } });

    const payload = {
      user: {
        id: user.id, email: user.email, name: user.name,
        created_at: user.created_at, email_verified_at: user.email_verified_at,
        user_type: user.user_type,
        isSuperAdmin: emailIsSuperAdmin(user.email) || user.user_type === 'super_admin',
      },
    };
    if (isNativeClient(req)) payload.token = token;
    return ok(res, payload);
  } catch (err) {
    if (isConnectionError(err)) return serviceUnavailable(res);
    return serverError(res, err);
  } finally {
    // The request ended before the code was judged (an error on the way):
    // that is not a wrong code.
    if (dayHold && !judged) await releaseAttempt(dayKey, dayHold).catch(() => {});
  }
}
