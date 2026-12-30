// POST /api/auth/logout
// POST /api/auth/logout  { everywhere: true }
//
// A plain sign-out clears this browser's cookies (the iPhone app forgets
// its token). The session itself is a signed token with no record on the
// server, so a copy of it made earlier would go on working for up to 30
// days. "Sign out everywhere" (Account, Security) is the answer to that:
// it ends every session the account has, on every device, this one
// included, by moving users.password_changed_at to now (auth.js
// endAllSessions). Only a live session can ask for it, and an admin
// "viewing as" someone cannot.
import { clearSessionCookie, liveSessionUserId, endAllSessions, refuseImpersonated } from '../_lib/auth.js';
import { clearOperatorPass } from '../_lib/operatorPass.js';
import { readBody } from '../_lib/body.js';
import { recordAudit } from '../_lib/audit.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import { requireSameOrigin } from '../_lib/security.js';
import { methodNotAllowed, noContent, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  const body = await readBody(req).catch(() => ({}));
  if (body?.everywhere === true) {
    // Unlike the plain sign-out, this one must not report success unless
    // it happened: the person is relying on it.
    try {
      if (refuseImpersonated(req, res)) return;
      await ensureSchemaApplied();
      const userId = await liveSessionUserId(req);
      // No live session: there is nothing of this caller's left to end.
      if (userId) {
        await endAllSessions(userId);
        recordAudit(req, { actor: { id: userId }, targetUserId: userId, action: 'auth.logout_everywhere', meta: {} });
      }
    } catch (err) {
      return serverError(res, err);
    }
  }
  clearSessionCookie(res);
  clearOperatorPass(res);
  return noContent(res);
}
