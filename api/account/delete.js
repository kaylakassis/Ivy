// POST /api/account/delete - irreversibly deletes the authenticated user's
// account and every row tied to it.
//
// Safety:
//   • Requires a JSON body { confirmEmail } that matches the user's email
//     (server-side check), so a malicious tab can't trigger deletion just
//     by sliding past CSRF.
//   • Requires the same-origin check + authenticated session.
//   • Requires proof that the person asking is the owner and not someone
//     holding a copied or left-open session (the email is no secret to
//     them): { password }, checked against the account. An iPhone app from
//     before this has no password field, so a request without one is
//     accepted only from a session that signed in within the last 10
//     minutes; otherwise the answer tells them to sign out, sign in again
//     and delete within 10 minutes. Deleting stays possible in every build.
//
// Cascade strategy: workspaces.owner_id has ON DELETE CASCADE → deleting
// the user row drops the workspace, which cascades to every workspace-
// scoped table. auth_tokens.user_id also cascades. We don't keep server
// logs of personal data so there's nothing more to scrub.
//
// After delete we clear the session cookie so the browser is signed out.
import { sql } from '../_lib/db.js';
import {
  requireUser, clearSessionCookie, invalidateUserCache, refuseImpersonated,
  verifyPassword, signedInWithin,
} from '../_lib/auth.js';
import { enforce } from '../_lib/rate-limit.js';
import { invalidateOwnerWorkspace } from '../_lib/clientPortal.js';
import { invalidateHelperCache } from '../_lib/helpers.js';
import { readBody } from '../_lib/body.js';
import { requireSameOrigin } from '../_lib/security.js';
import { sendEmail, emailShell } from '../_lib/email.js';
import { cancelSubscription, platformStripeSecret } from '../_lib/stripe.js';
import { createToken, KIND_RECOVER, appUrl } from '../_lib/tokens.js';
import { recordAudit } from '../_lib/audit.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';

function escapeText(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;

  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (refuseImpersonated(req, res)) return;

    const body = await readBody(req);
    const confirmEmail = (body.confirmEmail || '').toString().trim().toLowerCase();

    if (!confirmEmail) {
      return badRequest(res, 'confirmEmail is required');
    }
    if (confirmEmail !== (user.email || '').toLowerCase()) {
      return badRequest(res, "Email doesn't match the account we're about to delete");
    }

    // The password, or a sign-in in the last 10 minutes (see the top of
    // this file). 403, not 401: the app reads a 401 here as "signed out".
    const password = typeof body.password === 'string' ? body.password : '';
    if (password) {
      // Five tries per 15 minutes per account, so this cannot be used to
      // guess the password with a borrowed session.
      if (await enforce(req, res, [{ key: `account:delete:${user.id}`, max: 5, windowSeconds: 15 * 60 }])) return;
      const { rows: pwRows } = await sql`SELECT password_hash FROM users WHERE id = ${user.id}`;
      if (!pwRows[0]?.password_hash || !(await verifyPassword(password, pwRows[0].password_hash))) {
        recordAudit(req, { actor: user, targetUserId: user.id, action: 'account.delete.failed', meta: { reason: 'wrong_password' } });
        return res.status(403).json({ error: 'Wrong password.', code: 'wrong_password' });
      }
    } else if (!signedInWithin(req)) {
      return res.status(403).json({
        error: 'To delete your account, confirm your password. If there is nowhere to type it, sign out, sign in again, and delete your account within 10 minutes.',
        code: 'password_required',
      });
    }

    // Snapshot identity for the confirmation email before the DELETE
    // cascade wipes the row.
    const userEmail = user.email;
    const userName = user.name || '';

    // Cancel any active platform subscription BEFORE we drop the row.
    // Otherwise Stripe keeps billing the customer for a workspace that no
    // longer exists to receive (or act on) the webhooks. Immediate
    // cancel since the account is gone. Best-effort: deletion must
    // proceed even if Stripe is unreachable.
    try {
      const secretKey = platformStripeSecret();
      if (secretKey) {
        const subRows = await sql`
          SELECT stripe_subscription_id
          FROM workspaces
          WHERE owner_id = ${user.id} AND stripe_subscription_id IS NOT NULL
        `;
        for (const w of subRows.rows) {
          await cancelSubscription({
            secretKey, subscriptionId: w.stripe_subscription_id, atPeriodEnd: false,
          }).catch((e) => {
            console.error('[account/delete] subscription cancel failed:', w.stripe_subscription_id, e.message);
          });
        }
      }
    } catch (subErr) {
      console.error('[account/delete] subscription cleanup failed:', subErr.message);
    }

    // Audit the deletion BEFORE we mutate the row - the audit_events
    // row outlives the user (target_user_id is ON DELETE SET NULL),
    // so the trail of who-deleted-when survives even after the cron
    // hard-deletes 30 days from now. Meta carries the original email
    // so a future admin restore can verify identity.
    recordAudit(req, {
      actor: user,
      targetUserId: user.id,
      action: 'account.soft_delete',
      meta: { email: userEmail, name: userName },
    });

    // Soft-delete: stamp deleted_at + mangle the email so the unique
    // constraint frees the original address for re-signup. The row
    // stays for the 30-day grace window; db-prune.js hard-deletes
    // after, at which point the workspace cascades. requireUser
    // already rejects deleted_at rows so the session is effectively
    // dead immediately (the cookie clear below is belt-and-suspenders).
    //
    // Mangle pattern: 'someone@domain.tld' → 'someone+deleted-<uuid>@domain.tld'
    // - keeps the address parseable as an email and bounded in length.
    const mangledEmail = userEmail
      ? userEmail.replace(/^([^@]+)@(.+)$/, `$1+deleted-${user.id}@$2`)
      : `deleted-${user.id}@invalid.local`;
    // Helper at someone else's business: detach the login from the
    // owner's staff record first. The record (name, colour, every past
    // booking assignment) belongs to the business and stays; only the
    // sign-in goes. Best-effort - the account deletion must not depend
    // on it.
    await sql`
      UPDATE staff_members
         SET user_id = NULL, accepted_at = NULL, revoked_at = NOW(), updated_at = NOW()
       WHERE user_id = ${user.id}
    `.catch((e) => console.warn('[account/delete] helper detach failed:', e.message));
    invalidateHelperCache(user.id);
    const r = await sql`
      UPDATE users SET
        deleted_at = NOW(),
        email = ${mangledEmail},
        updated_at = NOW()
      WHERE id = ${user.id}
      RETURNING id
    `;

    clearSessionCookie(res);
    // Kill the cached user row + workspace blob so any in-flight
    // session on a warm function instance sees deleted_at immediately
    // and gets 401'd, rather than living for up to the cache TTL.
    invalidateUserCache(user.id);
    invalidateOwnerWorkspace(user.id);

    // Confirmation email - bypasses prefs since the user opted in by
    // running the destructive action. Best-effort; deletion already
    // succeeded so the API ack doesn't depend on email delivery.
    //
    // Behavior we describe in the copy MUST match what we actually did:
    // soft-deleted now, recoverable for 30 days, hard-deleted by the
    // db-prune cron after that. The 30-day mark is the
    // permanent-deletion date.
    if (r.rowCount > 0 && userEmail) {
      try {
        const fn = (userName || '').split(/\s+/)[0] || 'there';
        const supportEmail = process.env.EMAIL_REPLY_TO || 'hello@joinivy.ai';
        // 30-day recovery window matches db-prune.js's hard-delete cutoff.
        const ttlMinutes = 30 * 24 * 60;
        const finalDelete = new Date(Date.now() + ttlMinutes * 60 * 1000)
          .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
        // Mint a single-use recovery token. Best-effort - if this fails we
        // still send the email but fall back to "email support". Better to
        // confirm the deletion than to suppress the notice over a token blip.
        let recoverUrl = null;
        try {
          const raw = await createToken({ userId: user.id, kind: KIND_RECOVER, ttlMinutes });
          recoverUrl = `${appUrl()}/account-recover?token=${encodeURIComponent(raw)}`;
        } catch (tokErr) {
          console.error('[account/delete] recovery token mint failed:', tokErr.message);
        }
        const recoveryLine = recoverUrl
          ? `<p><strong>Changed your mind?</strong> One-click restore using the button below: it works any time before ${escapeText(finalDelete)}.</p>`
          : `<p><strong>Changed your mind?</strong> Email <a href="mailto:${escapeText(supportEmail)}" style="color:#5CC98E;text-decoration:underline;">${escapeText(supportEmail)}</a> before ${escapeText(finalDelete)} and we'll restore your account.</p>`;
        await sendEmail({
          to: userEmail,
          subject: 'Your Ivy account deletion request',
          html: emailShell({
            heading: `Your account deletion request`,
            preheader: `Here's what happens, and how to cancel.`,
            body: `<p>Hi ${escapeText(fn)},</p>
              <p>We've received your request to delete your Ivy account. Here's what happens next:</p>
              <ul style="padding-left:20px;margin:14px 0;">
                <li>Your account is scheduled for permanent deletion on <strong>${escapeText(finalDelete)}</strong></li>
                <li>Until then, it's deactivated but <strong>recoverable</strong></li>
                <li>After that date, your data is permanently erased and can't be restored</li>
              </ul>
              ${recoveryLine}
              <p>(Businesses you were a client of keep their own records of your transactions with them, as they're required to.)</p>`,
            ctaText: recoverUrl ? 'Keep my account →' : undefined,
            ctaUrl:  recoverUrl || undefined,
            footer: `Thanks for trying Ivy. If you have a moment, reply with what we could have done better.<br/>The Ivy Team`,
          }),
        });
      } catch (mailErr) {
        console.error('[account/delete] confirmation email failed:', mailErr.message);
      }
    }

    return ok(res, { deleted: r.rowCount > 0 });
  } catch (err) {
    return serverError(res, err);
  }
}
