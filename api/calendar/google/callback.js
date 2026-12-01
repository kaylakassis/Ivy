// GET /api/calendar/google/callback?code=...&state=...
// OAuth redirect target. Verifies state against the cookie set by /connect,
// exchanges the code for tokens and encrypts the refresh_token.
//   For the appointment import (the only kind while calendar sync is
//   switched off): stores the connection with no calendar to write to and
//   returns to the import screen. Ivy then only reads.
//   For a sync: also creates a dedicated "Ivy Bookings" calendar in the
//   user's account and returns to /calendar.
import { sql } from '../../_lib/db.js';
import { requireUser } from '../../_lib/auth.js';
import { ensureActiveWorkspace } from '../../_lib/workspaceGate.js';
import { encrypt } from '../../_lib/secrets.js';
import { exchangeCode, fetchUserEmail, createIvyCalendar, isGoogleConfigured } from '../../_lib/google.js';
import { appUrl } from '../../_lib/tokens.js';
import { CALENDAR_SYNC_ENABLED } from '../../_lib/calendarSync.js';
import { methodNotAllowed, serverError } from '../../_lib/json.js';

function parseCookies(req) {
  const raw = req.headers?.cookie || '';
  const out = {};
  raw.split(/;\s*/).forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1));
  });
  return out;
}

// Back to where the owner started: the import screen for an import, the
// Calendar for a sync.
function bounce(res, query, purpose = 'sync') {
  const params = new URLSearchParams(purpose === 'import' ? { import: 'google', ...query } : query);
  const url = `${appUrl()}${purpose === 'import' ? '/clients' : '/calendar'}?${params.toString()}`;
  res.statusCode = 302;
  res.setHeader('Location', url);
  // Always clear the state cookies on return.
  res.setHeader('Set-Cookie', [
    'gcal_state=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
    'gcal_purpose=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
  ]);
  res.end();
}

// While calendar sync is switched off, every connection is for the import.
function purposeOf(cookies) {
  return (!CALENDAR_SYNC_ENABLED || cookies.gcal_purpose !== 'sync') ? 'import' : 'sync';
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  let purpose = 'import';
  try {
    const cookies = parseCookies(req);
    purpose = purposeOf(cookies);
    if (!isGoogleConfigured()) return bounce(res, { google: 'unconfigured' }, purpose);

    const { code, state, error } = req.query;
    if (error) return bounce(res, { google: 'denied' }, purpose);
    if (!code || !state) return bounce(res, { google: 'invalid' }, purpose);

    if (!cookies.gcal_state || cookies.gcal_state !== state) {
      return bounce(res, { google: 'state-mismatch' }, purpose);
    }

    const user = await requireUser(req, res);
    if (!user) return; // requireUser already wrote a 401
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;

    const tokens = await exchangeCode({
      code,
      redirectUri: `${appUrl()}/api/calendar/google/callback`,
    });
    if (!tokens.refresh_token) {
      // Happens if the user previously connected and revoked our app
      // partway. prompt=consent in /connect should make this rare.
      return bounce(res, { google: 'no-refresh' }, purpose);
    }

    const email = await fetchUserEmail(tokens.access_token);
    const enc = encrypt(tokens.refresh_token);

    if (purpose === 'import') {
      // For the appointment import only. No "Ivy Bookings" calendar is made
      // and no calendar to write to is stored, so nothing Ivy does from here
      // on puts anything into the owner's Google Calendar
      // (api/_lib/googleConnection.js). A business that already has a sync
      // keeps it; one whose earlier sync had lapsed does not get it back by
      // importing.
      await sql`
        INSERT INTO calendar_settings (
          workspace_id, google_refresh_token_encrypted,
          google_calendar_id, google_email, google_connected_at
        ) VALUES (
          ${workspaceId}, ${enc}, NULL, ${email}, NOW()
        )
        ON CONFLICT (workspace_id) DO UPDATE SET
          google_calendar_id = CASE
            WHEN calendar_settings.google_refresh_token_encrypted IS NULL THEN NULL
            ELSE calendar_settings.google_calendar_id END,
          google_refresh_token_encrypted = EXCLUDED.google_refresh_token_encrypted,
          google_email                   = EXCLUDED.google_email,
          google_connected_at            = EXCLUDED.google_connected_at
      `;
      return bounce(res, { google: 'connected' }, purpose);
    }

    let calendarId;
    try {
      calendarId = await createIvyCalendar({ accessToken: tokens.access_token });
    } catch (err) {
      // If we can't create the dedicated calendar, fall back to the
      // user's primary so events still flow somewhere visible.
      // eslint-disable-next-line no-console
      console.warn('[google] could not create Ivy calendar:', err.message);
      calendarId = 'primary';
    }

    await sql`
      INSERT INTO calendar_settings (
        workspace_id, google_refresh_token_encrypted,
        google_calendar_id, google_email, google_connected_at
      ) VALUES (
        ${workspaceId}, ${enc}, ${calendarId}, ${email}, NOW()
      )
      ON CONFLICT (workspace_id) DO UPDATE SET
        google_refresh_token_encrypted = EXCLUDED.google_refresh_token_encrypted,
        google_calendar_id             = EXCLUDED.google_calendar_id,
        google_email                   = EXCLUDED.google_email,
        google_connected_at            = EXCLUDED.google_connected_at
    `;

    return bounce(res, { google: 'connected' }, purpose);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[google] callback failed:', err);
    return bounce(res, { google: 'error' }, purpose);
  }
}
