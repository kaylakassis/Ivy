// /api/clients/:id
//   GET    → single client (workspace-scoped)
//   PATCH  → update name / email / stage / tags / notes / lifetime_value / last_seen_at,
//            and the richer record (addressParts, birthday, pronouns,
//            emergencyContact, preferredContact, occupation, customFields)
//   DELETE → remove

import crypto from 'node:crypto';
import { sql } from '../_lib/db.js';
import { requireUser, validEmail } from '../_lib/auth.js';
import { forbidden } from '../_lib/json.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { readBody } from '../_lib/body.js';
import { requireSameOrigin } from '../_lib/security.js';
import { fetchOwnedClient, serializeClientFor, serializeClientMinimal, helperSeesMinimalClients, VALID_STAGES } from '../_lib/clients.js';
import { helperClientScope } from '../_lib/helpers.js';
import { blobPathnameForWorkspace } from '../_lib/blobScope.js';
import { ownStorageUrl } from '../_lib/ownStorage.js';
import { normalizePhone } from '../_lib/sms.js';
import { cleanClientOverride } from '../_lib/reminderSettings.js';
import { clientDetailColumns, loadFieldDefs, mergeCustomFields } from '../_lib/clientDetails.js';
import { clientsStillBilling, stillBillingMessage } from '../_lib/clientLiveBilling.js';
import { badRequest, methodNotAllowed, noContent, notFound, ok, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res, {
      helper: req.method === 'GET' ? ['clients', 'schedule'] : 'clients',
    });
    if (!workspaceId) return;
    const { id } = req.query;

    const existing = await fetchOwnedClient({ id, workspaceId });
    if (!existing) return notFound(res, 'Client not found');

    if (req.method === 'GET') {
      // Helper without the clients permission: minimal projection, and
      // only clients they are booked with unless they hold schedule.
      if (helperSeesMinimalClients(req)) {
        const scope = await helperClientScope(req.helper);
        if (scope !== null && !scope.includes(existing.id)) return notFound(res, 'Client not found');
        return ok(res, { client: serializeClientMinimal(existing) });
      }
      return ok(res, { client: serializeClientFor(req)(existing) });
    }

    if (req.method === 'PATCH') {
      const body = await readBody(req);
      const sets = [];
      const values = [];
      const push = (col, val) => { values.push(val); sets.push(`${col} = $${values.length}`); };

      if ('name' in body) {
        const v = (body.name || '').toString().trim();
        if (!v) return badRequest(res, 'Name cannot be empty');
        if (v.length > 120) return badRequest(res, 'Name too long');
        push('name', v);
      }
      if ('email' in body) {
        // The email on a client record is who the client portal shows that
        // record to (api/_lib/clientPortal.js): its invoices, documents,
        // bookings and messages. So it is checked, and only the owner may
        // change it. A helper who could set it to their own address would
        // see everything the business holds on that client.
        const next = body.email ? String(body.email).trim().toLowerCase() : null;
        if (next && (next.length > 254 || !validEmail(next))) return badRequest(res, "That email doesn't look right");
        const current = existing.email ? String(existing.email).trim().toLowerCase() : null;
        if (next !== current) {
          if (req.helper) return forbidden(res, "Only the owner can change a client's email");
          push('email', next);
          // A different address is a different portal identity: the account
          // linked through the old address no longer sees this record, and
          // the confirmed owner of the new one is linked the next time they
          // open their portal. (This is what undoes a mistyped address.)
          push('user_id', null);
          push('portal_hidden_at', null);
        } else if (next !== (existing.email ?? null) && !req.helper) {
          // Same address, tidied (capitals or spaces only).
          push('email', next);
        }
      }
      if ('phone' in body) {
        const raw = body.phone ? String(body.phone).trim() : null;
        if (raw === null || raw === '') push('phone', null);
        else {
          const norm = normalizePhone(raw);
          if (!norm) return badRequest(res, 'Phone number is not a valid format');
          push('phone', norm);
        }
      }
      if ('smsConsent' in body) {
        // Owners can record consent on behalf of the client (e.g. paper
        // intake form). Setting to false also nulls the consent
        // timestamp; setting to true stamps NOW() if not already set.
        if (body.smsConsent) {
          // A client who texted STOP can only be turned back on by
          // themselves (texting START, or their own portal setting).
          if (existing.sms_stopped_at) {
            return badRequest(res, 'This client texted STOP, so only they can turn texts back on, by texting START or in their own Ivy settings.');
          }
          // Use IS NULL guard via separate path - do it inline:
          const cur = existing.sms_consent_at;
          if (!cur) push('sms_consent_at', new Date().toISOString());
        } else {
          push('sms_consent_at', null);
        }
      }
      if ('stage' in body) {
        if (!VALID_STAGES.has(body.stage)) return badRequest(res, 'Invalid stage');
        push('stage', body.stage);
      }
      if ('tags' in body) {
        if (!Array.isArray(body.tags)) return badRequest(res, 'Tags must be an array of strings');
        push('tags', body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20));
      }
      if ('notes' in body) push('notes', body.notes == null ? null : String(body.notes).slice(0, 4000));
      // A helper cannot set what a client has spent either.
      if ('lifetimeValue' in body && !req.helper) {
        const n = Number(body.lifetimeValue);
        if (!Number.isFinite(n) || n < 0) return badRequest(res, 'lifetimeValue must be a non-negative number');
        push('lifetime_value', n);
      }
      if ('source' in body) push('source', body.source ? String(body.source).slice(0, 60) : null);
      if ('referredByClientId' in body) {
        const ref = body.referredByClientId ? String(body.referredByClientId) : null;
        if (ref) {
          if (ref === id) return badRequest(res, "A client can't refer themselves");
          const owns = await sql`SELECT id FROM clients WHERE id = ${ref} AND workspace_id = ${workspaceId}`;
          if (owns.rows.length === 0) return badRequest(res, 'Unknown referring client');
        }
        push('referred_by_client_id', ref);
      }
      if ('reminderSettings' in body) {
        // Per-client appointment reminders: { mode: 'default' | 'off' |
        // 'custom', minutes? }. 'default' (or null) clears the override.
        // The client's own portal opt-out is separate and is never
        // changed from here.
        const r = cleanClientOverride(body.reminderSettings);
        if (r.error) return badRequest(res, r.error);
        values.push(r.value ? JSON.stringify(r.value) : null);
        sets.push(`reminder_settings = $${values.length}::jsonb`);
      }
      if ('lastSeenAt' in body) push('last_seen_at', body.lastSeenAt ? new Date(body.lastSeenAt).toISOString() : null);
      // The richer record (address parts, birthday, emergency contact...).
      // addressParts also rewrites the one-line `address`; a bare `address`
      // (older app builds) replaces the parts, which then read as empty.
      const details = clientDetailColumns(body);
      if (details.errors.length) return badRequest(res, details.errors[0]);
      for (const [col, val] of Object.entries(details.cols)) push(col, val);
      if ('address' in body && !('addressParts' in body)) {
        push('address', body.address ? String(body.address).trim().slice(0, 500) : null);
        for (const col of ['address_street', 'address_city', 'address_region', 'address_postal_code', 'address_country']) push(col, null);
      }
      if ('customFields' in body) {
        const defs = await loadFieldDefs(workspaceId);
        const merged = mergeCustomFields(existing.custom_fields, body.customFields, defs);
        if (merged.errors.length) return badRequest(res, merged.errors[0]);
        values.push(JSON.stringify(merged.values));
        sets.push(`custom_fields = $${values.length}::jsonb`);
      }
      // Photo, attachments and gallery photos are links the browser sends
      // after uploading. A NEW link must be a file in the app's own upload
      // storage (api/_lib/ownStorage.js): the client and other program
      // members load the photo too, so a link to any other server would
      // tell that server who opened it. A link already saved on this
      // record is kept as it is, so re-saving an older record never fails.
      if ('photoUrl' in body) {
        const photoUrl = body.photoUrl ? String(body.photoUrl).slice(0, 1000) : null;
        if (photoUrl && photoUrl !== existing.photo_url && !ownStorageUrl(photoUrl)) {
          return badRequest(res, 'That photo could not be used. Please upload it again.');
        }
        push('photo_url', photoUrl);
      }
      if ('attachments' in body) {
        if (!Array.isArray(body.attachments)) {
          return badRequest(res, 'attachments must be an array');
        }
        if (body.attachments.length > 100) {
          return badRequest(res, 'Up to 100 attachments per client');
        }
        // Sanitize each entry - only the URL/type/name/uploadedAt
        // shape we control. Strip anything else clients send so a
        // client-side bug can't poison the row with arbitrary JSON.
        // blobPathname is derived server-side from the URL and only
        // kept when the object sits under this workspace's prefix.
        const storedAttachmentUrls = new Set((Array.isArray(existing.attachments) ? existing.attachments : []).map((a) => a?.url).filter(Boolean));
        const cleaned = body.attachments.map((a) => {
          const url = String(a?.url || '').slice(0, 1000);
          return {
            url,
            blobPathname: blobPathnameForWorkspace(url, workspaceId),
            type:       String(a?.type || '').slice(0, 80),
            name:       a?.name ? String(a.name).slice(0, 200) : null,
            uploadedAt: a?.uploadedAt ? String(a.uploadedAt).slice(0, 40) : new Date().toISOString(),
          };
        }).filter((a) => a.url && a.type && /^https:\/\//i.test(a.url)
          && (storedAttachmentUrls.has(a.url) || ownStorageUrl(a.url)));
        // Cast inline because the dynamic query builder produces a
        // bare $N placeholder; without the cast PG won't assign TEXT
        // to a JSONB column.
        values.push(JSON.stringify(cleaned));
        sets.push(`attachments = $${values.length}::jsonb`);
      }
      if ('galleryPhotos' in body) {
        if (!Array.isArray(body.galleryPhotos)) {
          return badRequest(res, 'galleryPhotos must be an array');
        }
        if (body.galleryPhotos.length > 200) {
          return badRequest(res, 'Up to 200 gallery photos per client');
        }
        // Same defense-in-depth shape sanitization as attachments -
        // we only persist the keys we render. Caption is optional;
        // takenAt is when the photo was actually taken (per the
        // owner's annotation); uploadedAt is the upload time we set
        // server-side if missing. The client-supplied blobPathname is
        // IGNORED: a photo already on the row keeps the pathname we
        // stored for it, a new one gets the pathname derived from its
        // URL when that URL sits under this workspace's blob prefix,
        // anything else is null (never deleted by us, left alone).
        const storedGallery = Array.isArray(existing.gallery_photos) ? existing.gallery_photos : [];
        const storedPathByUrl = new Map(storedGallery.filter((p) => p?.url).map((p) => [p.url, p.blobPathname || null]));
        const cleanedGallery = body.galleryPhotos.map((p) => {
          const url = String(p?.url || '').slice(0, 1000);
          return {
            id:           p?.id ? String(p.id).slice(0, 64) : crypto.randomUUID(),
            url,
            blobPathname: storedPathByUrl.has(url) ? storedPathByUrl.get(url) : blobPathnameForWorkspace(url, workspaceId),
            caption:      p?.caption ? String(p.caption).slice(0, 280) : null,
            takenAt:      p?.takenAt ? String(p.takenAt).slice(0, 40) : null,
            uploadedAt:   p?.uploadedAt ? String(p.uploadedAt).slice(0, 40) : new Date().toISOString(),
          };
        }).filter((p) => p.url && (storedPathByUrl.has(p.url) || ownStorageUrl(p.url)));
        values.push(JSON.stringify(cleanedGallery));
        sets.push(`gallery_photos = $${values.length}::jsonb`);
      }

      if (sets.length === 0) return ok(res, { client: serializeClientFor(req)(existing) });

      sets.push(`updated_at = NOW()`);
      values.push(id, workspaceId);
      const queryText = `
        UPDATE clients SET ${sets.join(', ')}
        WHERE id = $${values.length - 1} AND workspace_id = $${values.length}
        RETURNING *
      `;
      const { rows } = await sql.query(queryText, values);
      // Booking reminders read the email stored on each booking. When a
      // client who had none gets one (often after an import from a photo),
      // give it to their upcoming appointments that were booked without one.
      const newEmail = rows[0]?.email;
      if ('email' in body && newEmail) {
        await sql`
          UPDATE bookings SET client_email = ${newEmail}
           WHERE workspace_id = ${workspaceId} AND client_id = ${id}
             AND (client_email IS NULL OR client_email = '')
             AND cancelled_at IS NULL AND date >= CURRENT_DATE - 1`;
      }
      return ok(res, { client: serializeClientFor(req)(rows[0]) });
    }

    if (req.method === 'DELETE') {
      // A live Stripe-billed membership must be cancelled first: the
      // cascade would delete the membership row while Stripe kept
      // charging, and the reconcile job would then auto-provision a
      // brand-new client for the still-live subscription - silently
      // resurrecting the person the owner just deleted.
      // The same holds for a PayPal-billed membership and for a program
      // subscription; api/_lib/clientLiveBilling.js checks all three.
      const live = await clientsStillBilling(workspaceId, [id]);
      if (live.length > 0) return badRequest(res, stillBillingMessage(live, 1));
      await sql`DELETE FROM clients WHERE id = ${id} AND workspace_id = ${workspaceId}`;
      return noContent(res);
    }

    return methodNotAllowed(res, ['GET', 'PATCH', 'DELETE']);
  } catch (err) {
    return serverError(res, err);
  }
}
