// GET /api/admin/new-signups?days=1|7|30  (operator only)
//
// Recent sign-ups with what looked off about each one, and how many
// attempts were turned away. See api/_lib/signupLog.js.
import { requireSameOrigin } from '../_lib/security.js';
import { requireSuperAdmin } from '../_lib/admin.js';
import { newSignups } from '../_lib/signupLog.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  if (!requireSameOrigin(req, res)) return;
  if (!(await requireSuperAdmin(req, res))) return;
  try {
    res.setHeader?.('Cache-Control', 'no-store');
    return ok(res, await newSignups({ days: Number(req.query?.days) || 7 }));
  } catch (err) {
    return serverError(res, err);
  }
}
