// POST /api/helper/accept  (public, rate-limited)
//   { token, name?, password?, acceptedTermsVersion?, acceptedPrivacyVersion?,
//     acceptedAccountEmails?, marketingOptIn? }
//
// A new sign-in records email consent the same way /api/auth/signup does
// (api/_lib/emailConsent.js): acceptedAccountEmails must be true when sent,
// an old app that does not send it still works (recorded as NULL).
//
// Burns a helper invite link and attaches the invitee's login to the
// staff record (api/_lib/helpers.js acceptInvite).
//
//   • Email already has an Ivy account → the browser must be signed in AS
//     that account (the accept page sends them through /signin with
//     next= back here). We never take a password on this endpoint for an
//     existing account, so lockout + 2FA stay in /api/auth/login.
//   • No account yet → name + password + terms acceptance create one.
//     No workspace is minted: a helper owns nothing. The click proves
//     control of the inbox, so the email counts as verified.
//
// Refuses when the invitee is the workspace owner (owners do not help at
// their own business) and when the token is unknown / used / expired.
import { sql } from '../_lib/db.js';
import {
  liveSessionUserId, hashPassword, signSession, setSessionCookie, isNativeClient, invalidateUserCache,
  normalizeAccountEmail, isUniqueViolation,
} from '../_lib/auth.js';
import { validatePassword } from '../_lib/passwordPolicy.js';
import { readBody } from '../_lib/body.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { requireSameOrigin } from '../_lib/security.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION, acceptablePrivacyVersion, acceptableTermsVersion } from '../_lib/legal.js';
import { findLiveInvite, acceptInvite, invalidateHelperCache } from '../_lib/helpers.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { parseSignupConsent, recordSignupConsent, ACCOUNT_EMAILS_REQUIRED_MESSAGE } from '../_lib/emailConsent.js';

const EXPIRED = 'This invite link has expired or was already used. Ask the business to send a new one.';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    await ensureSchemaApplied();
    const ip = getClientIp(req);
    if (await enforce(req, res, [{ key: `helper-accept:ip:${ip}`, max: 10, windowSeconds: 10 * 60 }])) return;

    const body = await readBody(req);
    const raw = typeof body.token === 'string' ? body.token : '';
    const invite = await findLiveInvite(raw);
    if (!invite) return badRequest(res, EXPIRED);
    const email = normalizeAccountEmail(invite.email);

    const owner = await sql`SELECT id, email FROM users WHERE id = ${invite.owner_id} LIMIT 1`;
    if ((owner.rows[0]?.email || '').toLowerCase() === email) {
      return badRequest(res, 'That is the business owner’s own email. Helpers need their own sign-in.');
    }

    const existing = await sql`
      SELECT id, email, name FROM users WHERE LOWER(email) = ${email} AND deleted_at IS NULL LIMIT 1
    `;
    // Who is signed in here, by the same rules as everywhere else: a
    // session ended by a password change or "sign out everywhere" (or one
    // for a deleted account) is nobody, and must not accept an invite.
    const signedInAs = await liveSessionUserId(req);
    let userId;
    let created = false;
    let sessionToken = null;

    if (existing.rows.length > 0) {
      const account = existing.rows[0];
      if (!signedInAs) {
        return res.status(401).json({
          error: 'sign-in-required',
          message: 'This email already has an Ivy account. Sign in to accept the invite.',
          email,
        });
      }
      if (signedInAs !== account.id) {
        return res.status(403).json({
          error: 'wrong-account',
          message: `This invite was sent to ${email}. Sign out and sign in with that account.`,
          email,
        });
      }
      userId = account.id;
    } else {
      // Signed in as someone else while holding an invite for a brand-new
      // email: don't silently create a second account under their nose.
      if (signedInAs) {
        return res.status(403).json({
          error: 'wrong-account',
          message: `This invite was sent to ${email}. Sign out, then open the link again to create that sign-in.`,
          email,
        });
      }
      const name = (body.name || '').toString().trim().slice(0, 200);
      if (!name) return badRequest(res, 'Your name is required');
      const pw = validatePassword(body.password);
      if (!pw.ok) return badRequest(res, pw.error);
      if (!acceptableTermsVersion(body.acceptedTermsVersion)) {
        return badRequest(res, `You must accept the current Terms (${CURRENT_TERMS_VERSION}) to create a sign-in.`);
      }
      if (!acceptablePrivacyVersion(body.acceptedPrivacyVersion)) {
        return badRequest(res, `You must accept the current Privacy Policy (${CURRENT_PRIVACY_VERSION}) to create a sign-in.`);
      }
      const consent = parseSignupConsent(body);
      if (consent.refuse) {
        return badRequest(res, ACCOUNT_EMAILS_REQUIRED_MESSAGE.replace('an account', 'a sign-in'), { code: 'account_emails_required' });
      }
      const passwordHash = await hashPassword(body.password);
      // A second tap racing this one (or a signup for the same address in
      // between) loses on the unique email index: send them to sign in, the
      // same answer an existing account gets above, never a 500.
      let ins;
      try {
        ins = await sql`
          INSERT INTO users (
            email, password_hash, name, email_verified_at,
            terms_version, terms_accepted_at, privacy_version, privacy_accepted_at,
            last_login_at, last_active_at
          ) VALUES (
            ${email}, ${passwordHash}, ${name}, NOW(),
            ${acceptableTermsVersion(body.acceptedTermsVersion)}, NOW(), ${acceptablePrivacyVersion(body.acceptedPrivacyVersion)}, NOW(),
            NOW(), NOW()
          )
          RETURNING id
        `;
      } catch (insErr) {
        if (!isUniqueViolation(insErr)) throw insErr;
        return res.status(401).json({
          error: 'sign-in-required',
          message: 'This email already has an Ivy account. Sign in to accept the invite.',
          email,
        });
      }
      userId = ins.rows[0].id;
      created = true;
      try {
        const ua = req.headers['user-agent']?.toString().slice(0, 500) || null;
        await sql`
          INSERT INTO legal_acceptances (user_id, document, version, ip, user_agent)
          VALUES
            (${userId}, 'terms',   ${acceptableTermsVersion(body.acceptedTermsVersion)},   ${ip}, ${ua}),
            (${userId}, 'privacy', ${acceptablePrivacyVersion(body.acceptedPrivacyVersion) || CURRENT_PRIVACY_VERSION}, ${ip}, ${ua})
        `;
        await recordSignupConsent(req, { userId, consent, source: 'helper_invite' });
      } catch (legalErr) {
        // Same compensation as signup: never strand an account without
        // its acceptance proof.
        await sql`DELETE FROM users WHERE id = ${userId}`.catch(() => {});
        throw legalErr;
      }
    }

    if (invite.owner_id === userId) {
      return badRequest(res, 'You own this business. Helpers need their own sign-in.');
    }

    const attached = await acceptInvite({ invite, userId });
    if (!attached) {
      // Lost a race with a second click on the same link.
      if (created) await sql`DELETE FROM users WHERE id = ${userId}`.catch(() => {});
      return badRequest(res, EXPIRED);
    }
    invalidateHelperCache(userId);
    invalidateUserCache(userId);

    if (created) {
      sessionToken = signSession(userId);
      setSessionCookie(res, sessionToken);
    }

    const payload = {
      ok: true,
      created,
      workspaceId: invite.workspace_id,
      businessName: invite.biz_name || invite.workspace_name || 'A business',
      staffId: invite.staff_member_id,
    };
    if (created && isNativeClient(req)) payload.token = sessionToken;
    return ok(res, payload);
  } catch (err) {
    return serverError(res, err);
  }
}
