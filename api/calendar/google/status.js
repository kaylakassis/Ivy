// GET /api/calendar/google/status
// Cheap read for the import screen, the Calendar page and the Sync drawer.
// Returns whether the workspace is connected, what kind of connection it
// is, what email it's linked to, and when it connected. Never returns the
// encrypted refresh token.
import { sql } from '../../_lib/db.js';
import { requireUser } from '../../_lib/auth.js';
import { ensureActiveWorkspace } from '../../_lib/workspaceGate.js';
import { isGoogleConfigured } from '../../_lib/google.js';
import { describeConnection, importConnectionExpired, disconnectGoogle } from '../../_lib/googleConnection.js';
import { CALENDAR_SYNC_ENABLED } from '../../_lib/calendarSync.js';
import { methodNotAllowed, ok, serverError } from '../../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;

    const { rows } = await sql`
      SELECT google_email, google_connected_at, google_calendar_id, google_refresh_token_encrypted
      FROM calendar_settings
      WHERE workspace_id = ${workspaceId}
    `;
    let row = rows[0] || null;
    // An import connection that has had its time is dropped the moment
    // anyone looks, not only when the hourly job gets to it.
    if (row && importConnectionExpired(row)) { await disconnectGoogle(workspaceId); row = null; }
    const c = describeConnection(row);
    // The stored token itself never leaves the server.
    return ok(res, {
      configured: isGoogleConfigured(),
      connected:  c.connected,
      email:      c.email,
      connectedAt: c.connectedAt,
      // copying: bookings are being copied into the owner's Google Calendar.
      // importOnly: connected for the appointment import alone; Ivy reads,
      // never writes, and the connection ends by itself at disconnectsAt.
      copying:    c.copying,
      importOnly: c.importOnly,
      disconnectsAt: c.disconnectsAt,
      syncAvailable: CALENDAR_SYNC_ENABLED,
    });
  } catch (err) {
    return serverError(res, err);
  }
}
