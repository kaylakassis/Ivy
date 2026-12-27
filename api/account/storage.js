// GET /api/account/storage
// How much file storage the caller's business is using, and its allowance
// (api/_lib/storageAllowance.js). The browser asks this when an upload is
// refused, to say why in plain words.
import { requireUser } from '../_lib/auth.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { storageState, storageFullMessage } from '../_lib/storageAllowance.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    // Owner only, like the upload routes themselves.
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;
    const state = await storageState(workspaceId);
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, {
      usedBytes: state?.bytes ?? null,
      files: state?.files ?? null,
      allowanceGb: state?.allowanceGb ?? null,
      allowanceBytes: state?.allowanceBytes ?? null,
      full: !!state?.full,
      message: state?.full ? storageFullMessage(state.allowanceGb) : null,
      measuredAt: state?.measuredAt ? state.measuredAt.toISOString() : null,
    });
  } catch (err) {
    return serverError(res, err);
  }
}
