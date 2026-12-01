// What kind of Google connection a business has, and taking it away.
//
// Two kinds share the same columns on calendar_settings:
//   sync    a stored token AND a calendar to write to (google_calendar_id,
//           normally the "Ivy Bookings" calendar). New and changed bookings
//           are copied there (api/_lib/googleSync.js).
//   import  a stored token and NO calendar to write to. Made by the
//           "Appointments from Google Calendar" import. Ivy can list the
//           owner's events and nothing else happens; the copy-to-Google code
//           does nothing without a calendar id. It is dropped by itself
//           after IMPORT_CONNECTION_HOURS.
import { sql } from './db.js';
import { decrypt } from './secrets.js';
import { revokeToken } from './google.js';
import { IMPORT_CONNECTION_HOURS } from './calendarSync.js';

const HOUR_MS = 60 * 60 * 1000;

// { connected, importOnly, copying, email, connectedAt, disconnectsAt }
export function describeConnection(row, now = Date.now()) {
  const connected = !!row?.google_refresh_token_encrypted;
  const copying = connected && !!row.google_calendar_id;
  const importOnly = connected && !copying;
  const at = row?.google_connected_at ? new Date(row.google_connected_at).getTime() : null;
  return {
    connected,
    importOnly,
    copying,
    email: connected ? row.google_email || null : null,
    connectedAt: connected ? row.google_connected_at || null : null,
    disconnectsAt: importOnly ? new Date((at || now) + IMPORT_CONNECTION_HOURS * HOUR_MS).toISOString() : null,
  };
}

export function importConnectionExpired(row, now = Date.now()) {
  const c = describeConnection(row, now);
  return c.importOnly && new Date(c.disconnectsAt).getTime() <= now;
}

// Takes Ivy's access away at Google (best effort) and forgets it here. The
// "Ivy Bookings" calendar itself is the owner's and is left alone. Links
// from bookings to the events Ivy copied are cleared only when there was a
// sync to clear them for; an import-only connection never copied anything.
export async function disconnectGoogle(workspaceId) {
  const { rows } = await sql`
    SELECT google_refresh_token_encrypted, google_calendar_id FROM calendar_settings
     WHERE workspace_id = ${workspaceId}
  `;
  const row = rows[0];
  if (!row) return { wasConnected: false };
  const wasCopying = !!(row.google_refresh_token_encrypted && row.google_calendar_id);
  if (row.google_refresh_token_encrypted) {
    try {
      await revokeToken(decrypt(row.google_refresh_token_encrypted));
    } catch (err) {
      // Forget it here even if Google could not be told.
      console.warn('[google] revoke failed (continuing):', err.message);
    }
  }
  await sql`
    UPDATE calendar_settings SET
      google_refresh_token_encrypted = NULL,
      google_calendar_id             = NULL,
      google_email                   = NULL,
      google_connected_at            = NULL
    WHERE workspace_id = ${workspaceId}
  `;
  if (wasCopying) {
    await sql`
      UPDATE bookings SET google_event_id = NULL
       WHERE workspace_id = ${workspaceId} AND google_event_id IS NOT NULL
         AND (import_uid IS NULL OR import_uid NOT LIKE 'google:%')
    `;
  }
  return { wasConnected: !!row.google_refresh_token_encrypted, wasCopying };
}

// The hourly job: drop import connections that have had their time, whether
// or not the owner ever came back to finish.
export async function expireImportConnections({ limit = 200 } = {}) {
  const { rows } = await sql`
    SELECT workspace_id FROM calendar_settings
     WHERE google_refresh_token_encrypted IS NOT NULL
       AND google_calendar_id IS NULL
       AND COALESCE(google_connected_at, 'epoch'::timestamptz) < NOW() - (${IMPORT_CONNECTION_HOURS}::int * INTERVAL '1 hour')
     LIMIT ${limit}
  `;
  let dropped = 0;
  for (const r of rows) {
    try { await disconnectGoogle(r.workspace_id); dropped++; }
    catch (err) { console.warn('[google] could not drop an import connection:', err.message); }
  }
  return dropped;
}
