// /api/me/profile
//   GET   → returns the signed-in user's profile (name + email from
//           users, plus phone / address / photoUrl which live on the
//           per-workspace clients row).
//   PATCH → updates name (on users) + phone/address/photoUrl (on every
//           clients row connected to this user).
//           Also birthday ('YYYY-MM-DD' or '--MM-DD') and emergencyContact
//           ({ name, phone, relationship }): the client keeps these up to
//           date for the businesses they see. The business's private notes
//           and custom fields are never shown here. Email is read-only -
//           changing it is auth-critical and goes through a separate
//           flow (not built yet; documented).
//
// WHO GETS IT. A business's client record is tied to a person's account by
// email, and a business can cause that by itself: add a client with
// someone's address and the record is theirs the next time they open the
// portal. Being tied is therefore not consent. The profile is written to,
// and read from, only the records the person chose to share with
// (clients.profile_shared_at; api/_lib/schema.js). GET lists every tied
// business as `sharing: [{ clientId, businessName, shared, addedAt }]`;
// PATCH takes `shareWith: [clientId]` and `stopSharingWith: [clientId]`.
// Sharing hands the business the person's current details; stopping keeps
// what it already has and sends nothing more. The person's own copy is
// kept on their account (users.portal_profile), so it is the same whoever
// they share with, and it is still there when they share with nobody.
//
// Why phone/address/photo live on clients, not users: those columns
// were originally owner-controlled per-workspace (owner types in a
// new client's phone, etc.). When the client later claims their
// portal account, we link the clients row to the user via user_id.
// Letting the CLIENT edit their own contact info means propagating
// the update across every workspace they're a member of - owners
// see the latest value the client supplied next time they open the
// drawer.
import { sql } from '../_lib/db.js';
import { requireUser } from '../_lib/auth.js';
import { readBody } from '../_lib/body.js';
import { requireSameOrigin } from '../_lib/security.js';
import { normalizePhone } from '../_lib/sms.js';
import { clientDetailColumns, formatBirthday } from '../_lib/clientDetails.js';
import { blobPathnameForUser, isBlobHost } from '../_lib/blobScope.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';

// The photo URL arrives from the browser, so it is never trusted as-is:
//   • unchanged (already on one of my client rows, e.g. a photo the
//     business uploaded for me): fine, re-saving the form must not fail;
//   • a file in our upload storage: only from MY folder (user/<myId>/),
//     the one /api/me/photo-token signs uploads into;
//   • any other link (the older app's "Photo URL" field): https only.
// Returns an error string, or null when the URL is acceptable.
export async function checkPhotoUrl(url, userId) {
  let parsed;
  try { parsed = new URL(url); } catch { return 'Photo link must be a full https:// address'; }
  const { rows } = await sql`
    SELECT 1 FROM clients WHERE user_id = ${userId} AND profile_shared_at IS NOT NULL AND photo_url = ${url}
    UNION ALL
    SELECT 1 FROM users WHERE id = ${userId} AND portal_profile->>'photo_url' = ${url}
    LIMIT 1
  `.catch(() => ({ rows: [] }));
  if (rows.length) return null;
  if (parsed.protocol !== 'https:') return 'Photo link must start with https://';
  if (isBlobHost(parsed.hostname)) {
    return blobPathnameForUser(url, userId) ? null : 'That photo could not be used. Please upload it again.';
  }
  return null;
}

// What the client sees of the richer record: only what they can edit.
function portalDetails(row) {
  if (!row) return { birthday: null, emergencyContact: null };
  const em = { name: row.emergency_name || null, phone: row.emergency_phone || null, relationship: row.emergency_relationship || null };
  return {
    birthday: formatBirthday(row),
    emergencyContact: em.name || em.phone || em.relationship ? em : null,
  };
}

// Before a person's first save under users.portal_profile, their form is
// filled from a record they share with: the one shared longest (the most
// recently updated of those, when several were shared at the same moment).
// Never one they have not shared with, so a business that tied itself to
// them cannot put its own values in front of them (and through their next
// save, into every other business).
const PROFILE_COLS = `phone, address, photo_url, birth_month, birth_day, birth_year,
                 emergency_name, emergency_phone, emergency_relationship`;
async function sharedProfileRow(userId) {
  const { rows } = await sql.query(
    `SELECT ${PROFILE_COLS} FROM clients
      WHERE user_id = $1 AND profile_shared_at IS NOT NULL
      ORDER BY profile_shared_at ASC, updated_at DESC NULLS LAST
      LIMIT 1`,
    [userId],
  );
  return rows[0] || null;
}

// The person's profile as { <clients column>: value }: their own saved
// copy, or (never saved yet) what a record they share with holds.
const PROFILE_KEYS = ['phone', 'address', 'photo_url', 'birth_month', 'birth_day', 'birth_year',
  'emergency_name', 'emergency_phone', 'emergency_relationship'];
async function myProfile(userId) {
  let own = null;
  try {
    own = (await sql`SELECT portal_profile FROM users WHERE id = ${userId}`).rows[0]?.portal_profile || null;
  } catch (e) {
    console.error('[me/profile] own profile read failed:', e.message);
  }
  if (own && typeof own === 'object') return own;
  return sharedProfileRow(userId);
}

// Every business tied to this person, and whether they share with it.
async function sharingList(userId) {
  try {
    const { rows } = await sql`
      SELECT c.id, c.profile_shared_at, c.user_linked_at,
             COALESCE(NULLIF(btrim(cs.biz_name), ''), w.name, 'Business') AS business_name
        FROM clients c
        JOIN workspaces w ON w.id = c.workspace_id
        LEFT JOIN calendar_settings cs ON cs.workspace_id = c.workspace_id
       WHERE c.user_id = ${userId} AND c.portal_hidden_at IS NULL
       ORDER BY business_name ASC, c.created_at ASC
    `;
    return rows.map((r) => ({
      clientId: r.id,
      businessName: r.business_name,
      shared: !!r.profile_shared_at,
      addedAt: r.user_linked_at || null,
    }));
  } catch (e) {
    console.error('[me/profile] sharing list failed:', e.message);
    return [];
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// A list of the caller's client record ids, or null when it is not one.
function idList(v) {
  if (!Array.isArray(v) || v.length > 100) return null;
  const out = v.map((x) => String(x || ''));
  return out.every((x) => UUID_RE.test(x)) ? [...new Set(out)] : null;
}

// Start sharing with these records (only the caller's own, only ones not
// shared yet). The business gets the person's current details: each one
// the person has replaces what the business typed; one the person has not
// filled in leaves the business's value alone.
async function startSharing(userId, clientIds) {
  if (!clientIds.length) return;
  const mine = await myProfile(userId);
  if (!mine) {
    await sql`UPDATE clients SET profile_shared_at = NOW(), updated_at = NOW()
               WHERE user_id = ${userId} AND id = ANY(${clientIds}::uuid[]) AND profile_shared_at IS NULL`;
    return;
  }
  const hasBirthday = mine.birth_month != null && mine.birth_day != null;
  const hasEmergency = !!(mine.emergency_name || mine.emergency_phone || mine.emergency_relationship);
  await sql`
    UPDATE clients SET
      profile_shared_at = NOW(),
      phone     = COALESCE(${mine.phone}, phone),
      photo_url = COALESCE(${mine.photo_url}, photo_url),
      address   = COALESCE(${mine.address}, address),
      address_street      = CASE WHEN ${mine.address}::text IS NULL THEN address_street ELSE NULL END,
      address_city        = CASE WHEN ${mine.address}::text IS NULL THEN address_city ELSE NULL END,
      address_region      = CASE WHEN ${mine.address}::text IS NULL THEN address_region ELSE NULL END,
      address_postal_code = CASE WHEN ${mine.address}::text IS NULL THEN address_postal_code ELSE NULL END,
      address_country     = CASE WHEN ${mine.address}::text IS NULL THEN address_country ELSE NULL END,
      birth_month = CASE WHEN ${hasBirthday} THEN ${mine.birth_month} ELSE birth_month END,
      birth_day   = CASE WHEN ${hasBirthday} THEN ${mine.birth_day} ELSE birth_day END,
      birth_year  = CASE WHEN ${hasBirthday} THEN ${mine.birth_year} ELSE birth_year END,
      emergency_name         = CASE WHEN ${hasEmergency} THEN ${mine.emergency_name} ELSE emergency_name END,
      emergency_phone        = CASE WHEN ${hasEmergency} THEN ${mine.emergency_phone} ELSE emergency_phone END,
      emergency_relationship = CASE WHEN ${hasEmergency} THEN ${mine.emergency_relationship} ELSE emergency_relationship END,
      updated_at = NOW()
    WHERE user_id = ${userId} AND id = ANY(${clientIds}::uuid[]) AND profile_shared_at IS NULL
  `;
}

export default async function handler(req, res) {
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;

    if (req.method === 'GET') {
      // The person's own saved copy (see myProfile). PATCH saves it and
      // copies what changed to every record they share with.
      const u = await sql`SELECT name, email FROM users WHERE id = ${user.id}`;
      const ux = u.rows[0] || {};
      let phone = null;
      let address = null;
      let photoUrl = null;
      let more = { birthday: null, emergencyContact: null };
      try {
        const row = await myProfile(user.id);
        if (row) {
          phone    = row.phone || null;
          address  = row.address || null;
          photoUrl = row.photo_url || null;
          more = portalDetails(row);
        }
      } catch (e) {
        console.error('[me/profile GET] client read failed:', e.message);
      }
      return ok(res, {
        profile: {
          name:     ux.name || '',
          email:    ux.email || '',
          phone, address, photoUrl,
          ...more,
          sharing: await sharingList(user.id),
        },
      });
    }

    if (req.method === 'PATCH') {
      const body = await readBody(req);
      const patch = {};
      const errors = [];

      if ('name' in body) {
        const name = String(body.name || '').trim();
        if (!name) errors.push('Name is required');
        else if (name.length > 120) errors.push('Name is too long');
        else patch.name = name;
      }

      let phoneToSet; // undefined = don't touch; null = explicitly clear
      if ('phone' in body) {
        if (body.phone == null || String(body.phone).trim() === '') {
          phoneToSet = null;
        } else {
          const norm = normalizePhone(body.phone);
          if (!norm) errors.push('Phone number is not a valid format');
          else phoneToSet = norm;
        }
      }

      let addressToSet;
      if ('address' in body) {
        if (body.address == null || String(body.address).trim() === '') {
          addressToSet = null;
        } else {
          const a = String(body.address).trim();
          if (a.length > 500) errors.push('Address is too long');
          else addressToSet = a;
        }
      }

      let photoUrlToSet;
      if ('photoUrl' in body) {
        if (body.photoUrl == null || String(body.photoUrl).trim() === '') {
          photoUrlToSet = null;
        } else {
          const u = String(body.photoUrl).trim();
          if (u.length > 1000) errors.push('Photo URL is too long');
          else {
            const verdict = await checkPhotoUrl(u, user.id);
            if (verdict) errors.push(verdict);
            else photoUrlToSet = u;
          }
        }
      }

      // Birthday + emergency contact (validated like the owner side).
      const more = {};
      if ('birthday' in body) more.birthday = body.birthday;
      if ('emergencyContact' in body) more.emergencyContact = body.emergencyContact;
      const det = clientDetailColumns(more);
      errors.push(...det.errors);

      let shareIds = [];
      let stopIds = [];
      if ('shareWith' in body) {
        shareIds = idList(body.shareWith);
        if (!shareIds) errors.push('Could not read which businesses to share with');
      }
      if ('stopSharingWith' in body) {
        stopIds = idList(body.stopSharingWith);
        if (!stopIds) errors.push('Could not read which businesses to stop sharing with');
      }

      if (errors.length) return badRequest(res, errors.join(' · '));

      // Sharing choices first, so the details saved below reach exactly
      // the businesses the person has just chosen.
      if (stopIds?.length) {
        await sql`UPDATE clients SET profile_shared_at = NULL
                   WHERE user_id = ${user.id} AND id = ANY(${stopIds}::uuid[])`;
      }
      if (shareIds?.length) await startSharing(user.id, shareIds.filter((x) => !stopIds.includes(x)));

      if (patch.name !== undefined) {
        await sql`UPDATE users SET name = ${patch.name}, updated_at = NOW() WHERE id = ${user.id}`;
      }

      // Fan out the contact fields across every clients row this person
      // shares their profile with (never one a business merely tied to
      // them). Builds the SET clause dynamically so we only touch
      // columns the caller actually supplied (a PATCH that omits
      // `phone` should not nuke the existing phone everywhere).
      const sets = [];
      const params = [user.id];
      const push = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
      // Only what the person actually changed is sent on. The form (and
      // every app build so far) sends name, phone and address on each
      // save whether or not they were touched; passing an untouched value
      // along would overwrite a newer one a business has on its record
      // (a client who told them a new number in person).
      const had = (await myProfile(user.id)) || {};
      const changed = {};
      const supplied = { ...det.cols };
      if (phoneToSet    !== undefined) supplied.phone = phoneToSet;
      if (addressToSet  !== undefined) supplied.address = addressToSet;
      if (photoUrlToSet !== undefined) supplied.photo_url = photoUrlToSet;
      for (const [col, val] of Object.entries(supplied)) {
        if (!PROFILE_KEYS.includes(col)) continue;
        if ((had[col] ?? null) !== (val ?? null)) changed[col] = val ?? null;
      }
      // The person's own copy first: what they had, with what they just
      // changed on top. This is kept whoever they share with.
      if (Object.keys(supplied).length > 0) {
        try {
          const next = {};
          for (const k of PROFILE_KEYS) next[k] = k in changed ? changed[k] : (had[k] ?? null);
          await sql`UPDATE users SET portal_profile = ${JSON.stringify(next)}::jsonb WHERE id = ${user.id}`;
        } catch (e) {
          console.error('[me/profile PATCH] own profile save failed:', e.message);
        }
      }
      for (const [col, val] of Object.entries(changed)) push(col, val);
      // A new one-line address from the client replaces the business's
      // address parts (they would otherwise disagree).
      if ('address' in changed) {
        for (const col of ['address_street', 'address_city', 'address_region', 'address_postal_code', 'address_country']) push(col, null);
      }
      if (sets.length > 0) {
        sets.push('updated_at = NOW()');
        try {
          await sql.query(
            `UPDATE clients SET ${sets.join(', ')} WHERE user_id = $1 AND profile_shared_at IS NOT NULL`,
            params,
          );
        } catch (e) {
          // Most likely a missing column on a partial-schema dev DB -
          // log + continue so the name update sticks.
          console.error('[me/profile PATCH] clients update failed:', e.message);
        }
      }

      // Return the freshly-saved shape so the client can update local
      // state without a second round-trip.
      const u = await sql`SELECT name, email FROM users WHERE id = ${user.id}`;
      const row = await myProfile(user.id);
      return ok(res, {
        profile: {
          name:     u.rows[0]?.name || '',
          email:    u.rows[0]?.email || '',
          phone:    row?.phone || null,
          address:  row?.address || null,
          photoUrl: row?.photo_url || null,
          ...portalDetails(row),
          sharing: await sharingList(user.id),
        },
      });
    }

    return methodNotAllowed(res, ['GET', 'PATCH']);
  } catch (err) {
    return serverError(res, err);
  }
}
