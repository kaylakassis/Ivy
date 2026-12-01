// GET /api/calendar/google/connect
// Kicks off the Google OAuth flow. Returns an authorization URL the
// frontend immediately redirects to. We embed a CSRF state token tied
// to the user's session so the callback can verify it's the same user.
import crypto from 'node:crypto';
import { requireUser } from '../../_lib/auth.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { isGoogleConfigured, buildAuthUrl } from '../../_lib/google.js';
import { appUrl } from '../../_lib/tokens.js';
import { CALENDAR_SYNC_ENABLED } from '../../_lib/calendarSync.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  if (!requireSameOrigin(req, res)) return;
  try {
    if (!isGoogleConfigured()) {
      return badRequest(res, 'Google Calendar sync is not available right now. This is a set-up problem on Ivy\'s side, not yours. Email hello@joinivy.ai and we will fix it.');
    }
    const user = await requireUser(req, res);
    if (!user) return;

    // CSRF state: random nonce + the user id, signed-ish via HMAC of the
    // session cookie. Simpler approach: just a random token stored in a
    // short-lived cookie, compared on callback. Cookie is httpOnly so JS
    // can't fish it out, and SameSite=Lax keeps it scoped to our domain.
    const state = crypto.randomBytes(24).toString('hex');
    const isProd = process.env.VERCEL_ENV === 'production';
    // What the connection is for. While calendar sync is switched off it is
    // always the one-time import, whatever was asked: an older copy of the
    // app does not say, and must not be able to start a sync by not saying.
    const purpose = (!CALENDAR_SYNC_ENABLED || String(req.query?.purpose || '') === 'import') ? 'import' : 'sync';
    res.setHeader('Set-Cookie', [
      `gcal_state=${state}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax${isProd ? '; Secure' : ''}`,
      `gcal_purpose=${purpose}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax${isProd ? '; Secure' : ''}`,
    ]);

    const redirectUri = `${appUrl()}/api/calendar/google/callback`;
    const authUrl = buildAuthUrl({ redirectUri, state });
    return ok(res, { url: authUrl, purpose });
  } catch (err) {
    return serverError(res, err);
  }
}
