// Who may use the card saved for an invoice's client?
//
// The emailed invoice link is a bearer link: whoever holds it can open the
// invoice and pay it with a card they type in. That is fine, and it is how
// a partner or a parent pays someone's invoice. It must not be enough to
// charge the CLIENT'S saved card: a forwarded email, a shared screenshot or
// the business owner's own copy of the link would all be able to move the
// client's money with one tap.
//
// So the saved card is offered, and charged, only when the request proves
// it is the client:
//   'session'     - it carries a signed-in Ivy session (cookie, or the
//                   app's bearer token) for the account linked to the
//                   invoice's client record; or
//   'portal-link' - the link itself was made moments ago from that
//                   client's signed-in portal (access-link.js stamps it).
//                   The app opens the pay page in the phone's browser,
//                   where the client is usually not signed in, so the
//                   fresh link is the proof there.
// Anything else returns null and the page offers "Pay by card" only.
import { sql } from './db.js';
import { readSession } from './auth.js';

// How long a link made in the portal may use the saved card. Long enough
// to read the invoice and tap pay; short enough that the link is useless
// for this by the time it could have travelled anywhere.
const PORTAL_LINK_MINUTES = 30;

export async function savedCardPayerProof(req, inv, tokenHash) {
  if (!inv?.client_id || !inv?.workspace_id) return null;
  try {
    if (tokenHash && inv.portal_link_hash && inv.portal_link_hash === tokenHash && inv.portal_link_at
        && Date.now() - new Date(inv.portal_link_at).getTime() < PORTAL_LINK_MINUTES * 60 * 1000) {
      return 'portal-link';
    }
    const session = readSession(req);
    // An operator "viewing as" a client must not be able to spend their card.
    if (!session?.sub || session.imp) return null;
    const { rows } = await sql`
      SELECT u.id, u.email, u.email_verified_at, u.deleted_at, u.password_changed_at,
             c.user_id AS client_user_id, c.email AS client_email
        FROM users u
        JOIN clients c ON c.id = ${inv.client_id} AND c.workspace_id = ${inv.workspace_id}
       WHERE u.id = ${session.sub}`;
    const u = rows[0];
    if (!u || u.deleted_at) return null;
    // Same rule as requireUser: a session from before a password change is dead.
    if (u.password_changed_at && session.iat && session.iat * 1000 < new Date(u.password_changed_at).getTime()) return null;
    if (u.client_user_id) return u.client_user_id === u.id ? 'session' : null;
    // Not linked to any account yet: the portal would link it to this
    // account on their next visit (myClientIds), on the same condition.
    const same = String(u.email || '').trim().toLowerCase() === String(u.client_email || '').trim().toLowerCase();
    return u.email_verified_at && u.email && same ? 'session' : null;
  } catch {
    return null;   // any doubt: treat as a stranger
  }
}
