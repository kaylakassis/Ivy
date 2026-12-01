// POST /api/calendar/google/disconnect
// Takes Ivy's access to the owner's Google Calendar away: best-effort revoke
// at Google (so Ivy no longer appears in their connected apps) and the
// stored connection forgotten. The dedicated "Ivy Bookings" calendar is not
// deleted; it is the owner's to keep or remove. See api/_lib/googleConnection.js.
import { requireUser } from '../../_lib/auth.js';
import { ensureActiveWorkspace } from '../../_lib/workspaceGate.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { disconnectGoogle } from '../../_lib/googleConnection.js';
import { methodNotAllowed, ok, serverError } from '../../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;
    await disconnectGoogle(workspaceId);
    return ok(res, { connected: false });
  } catch (err) {
    return serverError(res, err);
  }
}
