// POST /api/auth/totp/enroll
//
// First half of two-factor setup. Generates + saves a TOTP secret
// (encrypted), generates 10 backup recovery codes (stored hashed),
// and returns everything the owner needs to add Ivy to their
// authenticator app: the otpauth:// URI (scan as QR via any client-
// side QR lib OR paste into 1Password), the base32 secret (for
// manual entry), and the plaintext backup codes (shown ONCE - the
// frontend must prompt the user to write them down).
//
// Enrollment is two-step: this endpoint provisions the secret;
// /api/auth/totp/verify confirms the user can actually generate a
// valid code from it before flipping enrolled_at = NOW(). Until verify
// succeeds, the login flow is NOT gated by 2FA - so a user who
// abandons the setup midway isn't locked out.
//
// Starting a setup never touches what sign-in uses today. The new secret
// and backup codes are kept as PENDING (users.totp_pending_*) and only
// replace the live ones when a code from the new setup is accepted. This
// endpoint used to overwrite the live secret and backup codes and clear
// enrolled_at at once: anyone holding a signed-in session (a stolen
// cookie) could switch 2-step off with one request, no password and no
// alert, then bind their own authenticator and lock the owner out.
//
// Starting a setup needs the current password, the same as turning 2-step
// off (disable.js):
//   body: { password }
// That used to apply only when 2-step was already on. The first setup did
// not ask, so a borrowed session could bind its own authenticator app and
// lock the owner out for good (a password reset ends at the code step too).
// An iPhone app from before this sends no password the first time and has
// no field for one, so a first setup without a password is accepted only
// from a session that signed in within the last 10 minutes.
import { sql } from '../../_lib/db.js';
import { requireUser, verifyPassword, refuseImpersonated, signedInWithin } from '../../_lib/auth.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { readBody } from '../../_lib/body.js';
import { enforce } from '../../_lib/rate-limit.js';
import { encrypt } from '../../_lib/secrets.js';
import {
  generateSecret, base32Encode, otpauthUrl,
  generateBackupCodes, hashBackupCode,
} from '../../_lib/totp.js';
import { recordAudit } from '../../_lib/audit.js';
import { badRequest, methodNotAllowed, ok, serverError, unauthorized } from '../../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (refuseImpersonated(req, res)) return;
    // Same rule as email codes: only an account whose email is confirmed
    // can turn on 2-step. Signup does not prove the inbox, so without this
    // someone could register another person's address, add their own app,
    // and keep the real owner out even after she resets the password.
    if (!user.email_verified_at) {
      return badRequest(res, 'Confirm your email address first, using the link we emailed you. Then come back and turn this on.');
    }

    // Confirm the password before preparing a setup. A signed-in session
    // alone is not enough, except a first setup from a session that signed
    // in moments ago (see the top of this file).
    const { rows } = await sql`
      SELECT password_hash, totp_enrolled_at, mfa_email_enabled_at FROM users WHERE id = ${user.id}
    `;
    const current = rows[0] || {};
    const alreadyOn = !!(current.totp_enrolled_at || current.mfa_email_enabled_at);
    const body = await readBody(req).catch(() => ({}));
    const password = String(body?.password || '');
    if (alreadyOn || password || !signedInWithin(req)) {
      if (!password && !alreadyOn) {
        return res.status(400).json({
          error: 'Enter your password to set up an authenticator app. If there is nowhere to type it, sign out, sign in again, and set it up within 10 minutes.',
          code: 'password_required',
        });
      }
      // Five tries per 15 minutes per account, so this cannot be used to
      // guess the password. (Five a minute was 7,200 guesses a day.)
      const blocked = await enforce(req, res, [
        { key: `totp:enroll:${user.id}`, max: 5, windowSeconds: 15 * 60 },
      ]);
      if (blocked) return;
      if (!password) {
        return res.status(400).json({
          error: 'Enter your password to change 2-step verification.',
          code: 'password_required',
        });
      }
      if (!current.password_hash || !(await verifyPassword(password, current.password_hash))) {
        recordAudit(req, {
          actor: user, targetUserId: user.id,
          action: 'totp.enroll.failed',
          meta: { reason: 'wrong_password' },
        });
        return unauthorized(res, 'Wrong password.');
      }
    }

    // Generate fresh secret + backup codes. The secret is what the
    // authenticator app stores; backup codes are emergency-only
    // single-use recovery for "lost my phone".
    const secret = generateSecret();
    const secretBase32 = base32Encode(secret);
    const backupCodes = generateBackupCodes(10);
    const hashedCodes = backupCodes.map((c) => ({ hash: hashBackupCode(c), used_at: null }));

    // Encrypt the secret at rest. encrypt() returns the ciphertext
    // bundle (iv + authtag + key id + ciphertext). Decryption happens
    // on the verify path + every login.
    const secretEncrypted = encrypt(secretBase32);

    // Saved as PENDING only. The live secret, the live backup codes and
    // enrolled_at are not touched here: sign-in keeps working exactly as
    // it did until verify.js accepts a code from this new setup. A newer
    // pending setup replaces an older one.
    await sql`
      UPDATE users SET
        totp_pending_secret_encrypted    = ${secretEncrypted},
        totp_pending_backup_codes_hashed = ${JSON.stringify(hashedCodes)}::jsonb,
        updated_at                       = NOW()
       WHERE id = ${user.id}
    `;

    // Audit. We don't include the secret or codes here - the audit
    // trail just records that an enrollment was initiated.
    recordAudit(req, {
      actor: user, targetUserId: user.id,
      action: 'totp.enroll.initiated',
      meta: { backup_code_count: backupCodes.length, replacing: alreadyOn },
    });

    return ok(res, {
      // Display label for the authenticator app - shows up under
      // 'Ivy:' with the user's email.
      secret: secretBase32,
      otpauth: otpauthUrl({ secretBase32, label: user.email }),
      backupCodes,
      // The frontend MUST surface this prominently - these are the
      // only chance to capture the codes in plaintext.
      message: 'Save these 10 backup codes somewhere safe - each is single-use, and we cannot show them again.',
    });
  } catch (err) {
    return serverError(res, err);
  }
}
