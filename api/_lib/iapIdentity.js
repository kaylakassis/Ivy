// Which business an App Store purchase belongs to.
//
// The purchase service (RevenueCat) files every purchase under an "app
// user id" that the app chooses, and tells us that id with each event.
// App versions up to 1.0.7 use the business's own id. That id is not a
// secret (it is part of the address of every file the business uploads),
// and anyone can file a purchase of their own under it, so an event under
// a business's id proves nothing about who bought.
//
// From 1.0.8 the app asks the server, signed in as the owner, for the
// business's purchase id: a long random value (iap_customer_key) that
// only this server and that owner's signed-in app ever see. A purchase
// filed under it was made from the owner's own app. Events under it are
// "proven"; events under the plain business id are "unproven" and are
// held to the stricter rules in api/billing/revenuecat-webhook.js.
//
// IAP_LEGACY_IDS=off ends the old way for every business: older app
// versions are told to update before they can buy, and a new purchase
// under a plain business id is never applied. Set it once nearly everyone
// is on 1.0.8 or later. Purchases already held keep renewing either way.
import crypto from 'node:crypto';
import { sql } from './db.js';
import { reportError } from './monitoring.js';

export const IAP_KEY_RE = /^ivy_[0-9a-f]{40}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const legacyIapIdsOff = () => String(process.env.IAP_LEGACY_IDS || '').trim().toLowerCase() === 'off';

// Shown by app versions up to 1.0.7 on their purchase screens (they show
// the words of a refused identify call).
export const UPDATE_APP_MESSAGE = 'To subscribe or restore a purchase on this device, first update Ivy to the latest version from the App Store.';

// The business's purchase id, made on first use. Owner only.
export async function issueIapCustomerKey(workspaceId, ownerId) {
  const fresh = `ivy_${crypto.randomBytes(20).toString('hex')}`;
  const { rows } = await sql`
    UPDATE workspaces
       SET iap_customer_key = COALESCE(iap_customer_key, ${fresh})
     WHERE id = ${workspaceId} AND owner_id = ${ownerId}
     RETURNING iap_customer_key
  `;
  return rows[0]?.iap_customer_key || null;
}

// An unproven Apple purchase that was not applied: raised once per
// purchase for a person to look at (the hourly ops email lists open
// cases). If it turns out to be the owner's own, from a very old app
// version, the owner is owed access for it.
export async function raiseUnprovenApplePurchase({ workspaceId, txn, keptRef = null, note }) {
  const ref = `apple:${txn}`;
  const made = await sql`
    INSERT INTO billing_conflicts (workspace_id, kind, kept_ref, extra_ref, action, detail)
    VALUES (${workspaceId}, 'apple_unproven', ${keptRef}, ${ref}, 'flagged', ${String(note || '').slice(0, 1000)})
    ON CONFLICT (kind, extra_ref) DO NOTHING
    RETURNING id
  `;
  if (made.rows.length) {
    reportError(new Error('Apple purchase not applied: it cannot be shown to be the owner\'s'), {
      workspaceId, extra: { kind: 'apple_unproven', extraRef: ref, keptRef },
    });
  }
  return made.rows.length > 0;
}
