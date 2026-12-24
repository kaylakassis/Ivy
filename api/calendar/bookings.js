// POST /api/calendar/bookings - owner-side booking creation.
// Same validation as the public booking flow (slot must be in availability,
// no conflicts, etc.) but lets the owner specify recurrence and an existing
// client_id (instead of always creating a lead).

import { sql } from '../_lib/db.js';
import { findClientByEmail } from '../_lib/clientResolve.js';
import { requireUser, validEmail } from '../_lib/auth.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { readBody } from '../_lib/body.js';
import { requireSameOrigin } from '../_lib/security.js';
import {
  hasConflict, losesBookingRace, withinAvailability, serializeBooking, VALID_RECURRENCE,
  videoRoomUrlForService,
} from '../_lib/calendar.js';
import { fireClientCreatedWorkflows } from '../_lib/workflows.js';
import { notifyNewBooking } from '../_lib/bookingNotify.js';
import { sendClientInvite, inviteNewClientsEnabled } from '../_lib/clientNotify.js';
import { keepAlive } from '../_lib/keepAlive.js';
import { storablePhone, findClientByPhone } from '../_lib/clientPhone.js';
import { notifyPackageExhausted } from '../_lib/packageNotify.js';
import { syncOnBookingCreated } from '../_lib/googleSync.js';
import {
  consumeCredit, restoreCredit, sendPackageRefusal, refusalForFailedConsume, packageUseModeFor,
} from '../_lib/packages.js';
import { attachIntakeForms } from '../_lib/intake.js';
import { badRequest, created, methodNotAllowed, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res, { helper: 'schedule' });
    if (!workspaceId) return;
    const body = await readBody(req);
    const date  = (body.date || '').toString();
    const start = Number(body.startMin);
    const end   = Number(body.endMin);
    const serviceId = body.serviceId ? String(body.serviceId) : null;
    const clientId  = body.clientId  ? String(body.clientId)  : null;
    const clientName  = (body.clientName  || '').toString().trim().slice(0, 120);
    const clientEmail = (body.clientEmail || '').toString().trim().toLowerCase();
    const notes = body.notes ? String(body.notes).slice(0, 4000) : null;
    const recurrenceRule  = body.recurrenceRule  ? String(body.recurrenceRule)  : null;
    const recurrenceUntil = body.recurrenceUntil ? String(body.recurrenceUntil) : null;
    const skipConflictCheck = !!body.skipConflictCheck;
    const staffId = body.staffId ? String(body.staffId) : null;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return badRequest(res, 'date must be YYYY-MM-DD');
    if (!Number.isInteger(start) || start < 0 || start >= 24 * 60) return badRequest(res, 'invalid startMin');
    if (!Number.isInteger(end) || end <= start || end > 24 * 60) return badRequest(res, 'invalid endMin');
    if (!clientName) return badRequest(res, "Client's name is required");
    // Email OR phone. Walk-ins and phone-only clients are daily reality
    // for solo service businesses - a manual booking must not force the
    // owner to invent a fake email. Confirmation email simply doesn't
    // send when there's no address (bookingNotify already guards).
    // Kept the way every other path keeps a phone number ("+15551234567"),
    // so the same person typed two ways is one client (storablePhone).
    const clientPhone = storablePhone(body.clientPhone);
    if (clientEmail && !validEmail(clientEmail)) return badRequest(res, 'That email doesn\'t look right');
    if (!clientEmail && !clientPhone && !clientId) {
      return badRequest(res, 'Add an email or phone number for the client');
    }
    if (!VALID_RECURRENCE.has(recurrenceRule)) return badRequest(res, 'Invalid recurrence rule');
    if (recurrenceUntil && !/^\d{4}-\d{2}-\d{2}$/.test(recurrenceUntil)) return badRequest(res, 'recurrenceUntil must be YYYY-MM-DD');

    // Validate service if provided + capture capacity for the slot
    // conflict check (group services let multiple bookings share a slot).
    let serviceCapacity = 1;
    let serviceAvailability = null;
    // Virtual services get a meeting link exactly like the public flow:
    // the owner's own link if set, else a per-booking Jitsi room. Owner-
    // created bookings used to get neither, so the client's confirmation
    // email, the portal and the event drawer had nothing to join.
    let videoRoomUrl = null;
    if (serviceId) {
      const r = await sql`
        SELECT id, capacity, availability, location_type, location_label
          FROM services WHERE id = ${serviceId} AND workspace_id = ${workspaceId}
      `;
      if (r.rows.length === 0) return badRequest(res, 'Unknown service');
      serviceCapacity = Math.max(1, Number(r.rows[0].capacity) || 1);
      serviceAvailability = r.rows[0].availability || null;
      videoRoomUrl = videoRoomUrlForService(r.rows[0]);
    }
    // Validate client if provided.
    let resolvedClientId = clientId;
    let newClientId = null; // set when this booking created the client record
    if (clientId) {
      const r = await sql`SELECT id FROM clients WHERE id = ${clientId} AND workspace_id = ${workspaceId}`;
      if (r.rows.length === 0) return badRequest(res, 'Unknown client');
    } else {
      // Try to attach by email, then by phone; create a client if missing.
      let existing = { rows: [] };
      if (clientEmail) {
        // Capitals do not matter (findClientByEmail).
        const known = await findClientByEmail(workspaceId, clientEmail);
        if (known) existing = { rows: [known] };
      }
      if (existing.rows.length === 0 && clientPhone) {
        const byPhone = await findClientByPhone(workspaceId, body.clientPhone);
        if (byPhone) existing = { rows: [byPhone] };
      }
      if (existing.rows.length > 0) {
        resolvedClientId = existing.rows[0].id;
      } else {
        const newClient = await sql`
          INSERT INTO clients (workspace_id, name, email, phone, stage, source)
          VALUES (${workspaceId}, ${clientName}, ${clientEmail || null}, ${clientPhone}, 'active', 'Direct booking')
          RETURNING *
        `;
        resolvedClientId = newClient.rows[0].id;
        newClientId = newClient.rows[0].id;
        // New client record → client_created workflows, like every other
        // creation path. Fire-and-forget; the helper never throws.
        fireClientCreatedWorkflows({ workspaceId, client: newClient.rows[0], source: 'owner-booking' });
      }
    }

    // Conflict check (owner can override with skipConflictCheck=true to handle
    // edge cases like double-booking by request).
    // bufferMin = the workspace's minimum gap between appointments. The public
    // + portal booking paths already honor it; the owner create/race-recheck
    // paths previously ignored it, so the owner could stack bookings tighter
    // than the buffer (and the two paths disagreed about what "conflicts").
    let bufferMin = 0;
    if (!skipConflictCheck) {
      const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
      const settings = await sql`SELECT availability, buffer_minutes FROM calendar_settings WHERE workspace_id = ${workspaceId}`;
      bufferMin = Math.max(0, Number(settings.rows[0]?.buffer_minutes || 0));
      if (settings.rows.length > 0 && !withinAvailability(settings.rows[0].availability, weekday, start, end, serviceAvailability)) {
        return badRequest(res, serviceAvailability
          ? 'That slot is outside this service’s availability - toggle Override to book anyway'
          : 'That slot is outside your availability - toggle Override to book anyway');
      }
      if (await hasConflict({ workspaceId, dateISO: date, start, end, serviceId, capacity: serviceCapacity, bufferMin })) {
        return badRequest(res, serviceCapacity > 1
          ? 'That class is full or the slot conflicts with another booking'
          : 'That slot conflicts with an existing booking or block');
      }
    }

    // Verify staff (if supplied) belongs to this workspace + is active.
    // This runs BEFORE the package step below: it used to run after, so a
    // booking refused here had already taken a paid session from the
    // client's package and never gave it back (each retry took another).
    // Defense-in-depth - never trust the browser-sent staff id alone.
    if (staffId) {
      try {
        const st = await sql`
          SELECT id FROM staff_members
           WHERE id = ${staffId} AND workspace_id = ${workspaceId} AND active = TRUE
        `;
        if (st.rows.length === 0) return badRequest(res, 'Unknown or inactive staff member');
      } catch (e) {
        // staff_members table not yet created (partial schema) - drop
        // the assignment quietly so the booking still saves.
        // eslint-disable-next-line no-console
        console.error('[bookings] staff_members lookup failed; ignoring staffId:', e.message);
      }
    }

    // Optional package credit consumption. The atomic decrement in
    // consumeCredit prevents two concurrent bookings from spending the
    // same last credit. We refuse the booking outright if the consume
    // fails - easier UX than silently falling back to "pay normally"
    // when the owner explicitly chose a package.
    const clientPackageId = body.clientPackageId ? String(body.clientPackageId) : null;
    let packageExhaustionEvent = null;
    // The mode this booking is made under (kept even if the business
    // later switches "use package sessions when").
    const packageUseMode = clientPackageId ? await packageUseModeFor(workspaceId) : null;
    if (clientPackageId) {
      if (!resolvedClientId) {
        return badRequest(res, 'Package bookings require a client');
      }
      // One package session pays for one visit. A repeating booking is a
      // single row that stands for many visits, so it can't be paid with
      // one session (it used to silently take just one).
      if (recurrenceRule) {
        return sendPackageRefusal(res, { code: 'package_recurring_unsupported', cp: null, audience: 'owner' });
      }
      const consumeResult = await consumeCredit({
        workspaceId,
        clientPackageId,
        clientId: resolvedClientId,
        serviceId,
      });
      if (!consumeResult.ok) {
        // Same atomic guard as every other path; re-read to say why
        // (used up, expired, not this service, not this client).
        return refusalForFailedConsume(res, {
          workspaceId, clientPackageId, clientId: resolvedClientId, serviceId, audience: 'owner',
        });
      }
      // Stash the exhaustion signal - fired AFTER the booking row is
      // inserted so the owner notification reflects the final state.
      if (consumeResult.exhausted) {
        packageExhaustionEvent = { clientPackageId, clientId: resolvedClientId };
      }
    }

    // Insert. If `staff_id` column hasn't migrated yet, self-heal by
    // adding it and retrying once - same pattern as
    // api/onboarding/state.js. Belt + suspenders for partial-schema
    // cold starts.
    let insert;
    const doInsert = () => sql`
      INSERT INTO bookings (
        workspace_id, service_id, client_id, client_name, client_email,
        date, start_min, end_min, notes, recurrence_rule, recurrence_until,
        client_package_id, staff_id, video_room_url, package_use_mode
      )
      VALUES (
        ${workspaceId}, ${serviceId}, ${resolvedClientId}, ${clientName}, ${clientEmail || null},
        ${date}, ${start}, ${end}, ${notes}, ${recurrenceRule}, ${recurrenceUntil},
        ${clientPackageId}, ${staffId}, ${videoRoomUrl}, ${packageUseMode}
      )
      RETURNING *
    `;
    try {
      insert = await doInsert();
    } catch (e) {
      if (/staff_id.*does not exist|column .* does not exist/i.test(e.message || '')) {
        // eslint-disable-next-line no-console
        console.error('[bookings] staff_id missing; self-healing column and retrying.');
        try { await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS staff_id UUID`; } catch {}
        try {
          insert = await doInsert();
        } catch (e2) {
          // Compensating action: the package credit was already
          // debited above. If the booking INSERT failed for any
          // reason (slot conflict, schema issue, DB blip), put the
          // credit back so the client isn't silently overcharged.
          if (clientPackageId) {
            try { await restoreCredit({ workspaceId, clientPackageId }); }
            catch (rErr) { console.error('[bookings] restoreCredit failed:', rErr.message); }
          }
          throw e2;
        }
      } else {
        if (clientPackageId) {
          try { await restoreCredit({ workspaceId, clientPackageId }); }
          catch (rErr) { console.error('[bookings] restoreCredit failed:', rErr.message); }
        }
        throw e;
      }
    }

    // Optimistic double-booking resolution. The pre-insert hasConflict()
    // can be passed by two concurrent requests for the same slot; now
    // that our row is committed, check whether enough conflicting
    // bookings rank before us to push us past capacity. If so we lost the
    // race - undo this booking (and any package credit) and report the
    // conflict, exactly as the pre-check would have. Owner overrides skip
    // this just like the pre-check.
    if (!skipConflictCheck) {
      const lost = await losesBookingRace({
        workspaceId, dateISO: date, start, end, serviceId,
        capacity: serviceCapacity, bufferMin,
        bookingId: insert.rows[0].id, createdAt: insert.rows[0].created_at,
      }).catch((e) => {
        // If the recheck itself errors, don't undo a real booking over a
        // transient blip - log and keep it (pre-check already passed).
        // eslint-disable-next-line no-console
        console.error('[bookings] race recheck failed; keeping booking:', e.message);
        return false;
      });
      if (lost) {
        await sql`DELETE FROM bookings WHERE id = ${insert.rows[0].id}`.catch(() => {});
        if (clientPackageId) {
          try { await restoreCredit({ workspaceId, clientPackageId }); }
          catch (rErr) { console.error('[bookings] restoreCredit failed:', rErr.message); }
        }
        return badRequest(res, serviceCapacity > 1
          ? 'That class just filled up - please pick another slot'
          : 'That slot was just booked - please pick another time');
      }
    }

    // Auto-create the client-side chat thread + send the client a confirmation.
    // Don't notify the owner here (they're the one who just created it).
    notifyNewBooking({ workspaceId, bookingId: insert.rows[0].id, source: 'owner' });
    // A client added through this booking gets the portal invite when the
    // business invites new clients automatically (same rule as Add client).
    // Only once the booking stuck, so a refused slot sends nothing.
    if (newClientId && clientEmail) {
      keepAlive(inviteNewClientsEnabled(workspaceId)
        .then((on) => (on ? sendClientInvite({ workspaceId, clientId: newClientId }) : null))
        .catch(() => {}));
    }
    // Best-effort Google Calendar push. Failures log + skip; never block.
    syncOnBookingCreated({ workspaceId, bookingId: insert.rows[0].id });
    // Auto-send any intake forms the service has attached.
    attachIntakeForms({ workspaceId, bookingId: insert.rows[0].id });
    // Tell the owner the client just used their last session - actionable
    // moment to offer a renewal. Fire-and-forget; the booking still succeeds.
    if (packageExhaustionEvent) {
      notifyPackageExhausted({ workspaceId, ...packageExhaustionEvent });
    }
    return created(res, { booking: serializeBooking(insert.rows[0], { redactMoney: !!req.helper }) });
  } catch (err) {
    return serverError(res, err);
  }
}
