// Shared calendar helpers: slot computation, availability check, format helpers.
// Used by both the owner-side API (validate booking before insert) and frontend.
import { sql } from './db.js';
import { getOrSet, invalidate as cacheInvalidate } from './hotCache.js';
import { serviceFollowsDefault } from './reminderSettings.js';
import { cleanHttpsUrl } from './siteLinkSafety.js';

const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const VALID_HANDLE = HANDLE_RE;

// Cache TTL for calendar_settings. Hot read on every public booking
// page load + every cron iteration; rarely changes in steady state.
// Short enough that a settings edit (biz_name, availability hours,
// new tagline) becomes visible within ~30s even without explicit
// invalidation — the calendar PATCH endpoint calls
// invalidateCalendarSettings after each write so the change is
// instant in practice.
const CAL_SETTINGS_TTL_MS = 30_000;

export function ensureCalendarSettings(workspaceId) {
  // Create default settings row if one doesn't exist; return the row.
  return sql`
    INSERT INTO calendar_settings (workspace_id) VALUES (${workspaceId})
    ON CONFLICT (workspace_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id
    RETURNING *
  `.then((r) => r.rows[0]);
}

// Cache-backed read for the calendar_settings row. Returns the raw row
// (so callers can pass it to serializeSettings or pluck individual
// columns) or null when the workspace has no settings row yet (the
// caller should fall back to ensureCalendarSettings to create the
// default). null is cached so a brand-new workspace isn't re-queried
// every hit.
export async function fetchCalendarSettings(workspaceId) {
  if (!workspaceId) return null;
  return getOrSet(`cs:${workspaceId}`, CAL_SETTINGS_TTL_MS, async () => {
    const { rows } = await sql`
      SELECT * FROM calendar_settings WHERE workspace_id = ${workspaceId} LIMIT 1
    `;
    return rows[0] || null;
  });
}

// Call from any write path that mutates calendar_settings (calendar
// PATCH, branding, slug rename) so the next read picks up the change
// without waiting for the TTL.
export function invalidateCalendarSettings(workspaceId) {
  if (workspaceId) cacheInvalidate(`cs:${workspaceId}`);
}

// Store merged reminder settings (mergeReminderPatch in
// api/_lib/reminderSettings.js). null leaves that audience as it is.
// Returns the updated calendar_settings row.
export async function saveReminderSettings(workspaceId, { clients = null, owner = null }) {
  await ensureCalendarSettings(workspaceId);
  const { rows } = await sql`
    UPDATE calendar_settings SET
      client_reminders = COALESCE(${clients ? JSON.stringify(clients) : null}::jsonb, client_reminders),
      owner_reminders  = COALESCE(${owner ? JSON.stringify(owner) : null}::jsonb, owner_reminders),
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId}
    RETURNING *
  `;
  invalidateCalendarSettings(workspaceId);
  return rows[0];
}

// The workspace's IANA timezone, or 'UTC' when unset. Cheap (cache-backed via
// fetchCalendarSettings) and always non-null so it's safe to interpolate into
// `... AT TIME ZONE ${tz}` — a NULL there would blow up the whole expression.
// This is THE source of the tz used by every "today/this-month" rollup.
export async function workspaceTimeZone(workspaceId) {
  if (!workspaceId) return 'UTC';
  const s = await fetchCalendarSettings(workspaceId);
  return (s && s.timezone) || 'UTC';
}

export function serializeSettings(row) {
  if (!row) return null;
  return {
    bizName:        row.biz_name,
    slug:           row.slug,
    slotMinutes:    row.slot_minutes,
    slotFitService: !!row.slot_fit_service,
    bufferMinutes:  row.buffer_minutes,
    minNoticeHours: row.min_notice_hours == null ? 24 : Number(row.min_notice_hours),
    maxAdvanceDays: row.max_advance_days == null ? 60 : Number(row.max_advance_days),
    // When a package session counts as used: 'booking' | 'completion'.
    packageUseOn:   row.package_use_on === 'completion' ? 'completion' : 'booking',
    // Portal invite for newly added clients (NULL = on). Written through
    // /api/clients/invite-settings.
    inviteNewClients: row.invite_new_clients !== false,
    availability:   row.availability || {},
    discoverable:   !!row.discoverable,
    tagline:        row.tagline || '',
    leadInstantReplyEnabled: row.lead_instant_reply_enabled !== false,
    leadInstantReplyMessage: row.lead_instant_reply_message || '',
    category:       row.category || null,
    timezone:       row.timezone || null,
    brandLogoUrl:     row.brand_logo_url || null,
    brandAccentColor: row.brand_accent_color || null,
    addressLabel:   row.address_label || '',
    lat:            row.lat == null ? null : Number(row.lat),
    lng:            row.lng == null ? null : Number(row.lng),
    updatedAt:      row.updated_at,
    // 1.0.6: how long a booking request holds its time (12 / 24 / 48 hours).
    requestHoldHours: [12, 24, 48].includes(Number(row.request_hold_hours)) ? Number(row.request_hold_hours) : 24,
    // 1.0.6 waitlist switches (api/_lib/waitlist.js).
    waitlistEnabled:  row.waitlist_enabled !== false,
    waitlistAutoFill: row.waitlist_auto_fill !== false,
    waitlistOfferHours: [1, 2, 4, 12, 24].includes(Number(row.waitlist_offer_hours)) ? Number(row.waitlist_offer_hours) : 2,
  };
}

// What a visitor's page gets. The booking page needs the hours, the slot
// rules and the look; it does not need the owner's own switches, the text
// of their automatic reply to leads, or the exact map point of what may be
// someone's home. The keys stay (emptied) so an older app that expects them
// still reads a value of the right kind.
export function publicSettings(row) {
  const s = serializeSettings(row);
  if (!s) return s;
  return {
    ...s,
    leadInstantReplyEnabled: false,
    leadInstantReplyMessage: '',
    inviteNewClients: false,
    waitlistAutoFill: false,
    lat: null,
    lng: null,
  };
}
// Same idea for a service: reminder timings and which intake forms are
// attached are how the owner runs things, not something a visitor uses.
export function publicService(row) {
  const s = serializeService(row);
  if (!s) return s;
  return { ...s, reminderMinutes: [], reminderUseDefault: true, intakeFormTemplateIds: [] };
}

// A phone number the business chose to show clients, pulled from the
// free-text contact block they print on invoices (calendar_settings.
// biz_contact, e.g. "123 Main St\n(512) 555-0100 · hello@x.com"). Returns
// the first international (+...) or North American shaped number, as
// written, or null. Input is capped and the patterns are bounded, so
// hostile text stays cheap.
export function publicContactPhone(contact) {
  if (typeof contact !== 'string' || !contact) return null;
  const text = contact.slice(0, 600);
  const intl = text.match(/\+\d[\d ().-]{6,20}\d/);
  if (intl) {
    const digits = intl[0].replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) return intl[0].trim();
  }
  const na = text.match(/(?:\b1[ .-]?)?\(?\b\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/);
  return na ? na[0].trim() : null;
}

// An email address the business chose to show clients, from the same
// free-text contact block. The first address in it, or null. This, not the
// owner's sign-in address, is what a calendar invite names as organizer:
// the invite is a file that gets forwarded, shared and synced.
export function publicContactEmail(contact) {
  if (typeof contact !== 'string' || !contact) return null;
  const m = contact.slice(0, 600).match(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}/);
  return m ? m[0] : null;
}

// Categories for Discover. Owners pick one (or none). The set MUST stay
// in sync with src/lib/categories.js on the client - the server-side
// list gates which values can be saved on a workspace.
export const DISCOVER_CATEGORIES = [
  'Wellness', 'Beauty', 'Fitness', 'Health',
  'Home', 'Pet', 'Creative', 'Education', 'Events',
  'Professional', 'Other',
];
export const DISCOVER_CATEGORY_SET = new Set(DISCOVER_CATEGORIES);

// opts.reminderDefaultMinutes: the business's default client reminder
// schedule. A service that follows the default reports it as its
// reminderMinutes, so older app versions (which only know reminderMinutes)
// show and save back the schedule clients really get.
export function serializeService(row, opts = {}) {
  if (!row) return null;
  const followsDefault = serviceFollowsDefault(row);
  const defaultMins = Array.isArray(opts.reminderDefaultMinutes) ? opts.reminderDefaultMinutes : null;
  return {
    id:                row.id,
    name:              row.name,
    durationMinutes:   row.duration_minutes,
    price:             Number(row.price || 0),
    displayOrder:      row.display_order,
    description:       row.description || '',
    photoUrl:          row.photo_url || '',
    prepInstructions:  row.prep_instructions || '',
    reminderMinutes:   (followsDefault && defaultMins)
      ? defaultMins.slice()
      : (row.reminder_minutes || DEFAULT_REMINDERS.slice()),
    // true = this service follows the business reminder default
    // (Calendar > Reminders); false = its own reminderMinutes.
    reminderUseDefault: followsDefault,
    capacity:          row.capacity || 1,
    intakeFormTemplateIds: row.intake_form_template_ids || [],
    depositType:       row.deposit_type || 'none',
    depositAmount:     Number(row.deposit_amount || 0),
    locationType:      row.location_type || 'in_person',
    locationLabel:     row.location_label || '',
    // Owner screens only: a meeting link the 1.0.6 clean-up removed
    // because it was not an https link, kept so the owner can re-enter it.
    ...(opts.owner ? { meetingLinkRemoved: row.meeting_link_removed || null } : {}),
    visibility:        row.visibility || 'public',
    travelBufferMinutes: row.travel_buffer_minutes || 0,
    // Per-service color the owner picked in ServicesDrawer for
    // calendar legibility. Null → renderer falls back to accent.
    color:             row.color || null,
    cancellationFeeAmount:  Number(row.cancellation_fee_amount || 0),
    cancellationWindowHours: Number.isInteger(row.cancellation_window_hours)
      ? row.cancellation_window_hours : 24,
    noShowFeeAmount:   Number(row.no_show_fee_amount || 0),
    customFields:      row.custom_fields || [],
    addOns:            row.add_ons || [],
    // Per-service availability override. null → inherit workspace
    // general availability. When set, shape mirrors calendar_settings:
    //   { "0": [], "1": [{start, end}], ... }  (0 = Sunday)
    // Slot computation intersects this with the workspace windows so a
    // service can only narrow availability, never expand outside hours.
    availability:      row.availability || null,
    // 1.0.6: public bookings of this service are requests the owner
    // confirms (api/_lib/bookingRequests.js). Off = book straight away.
    requireApproval:   !!row.require_approval,
  };
}

// What a public page (booking page, Discover profile) may show as a
// service's location. For a virtual service location_label is the owner's
// own meeting room link: booked clients get it in their confirmation, the
// public never sees it (anyone holding it could walk into paid sessions).
export function publicLocationLabel(locationType, label) {
  if ((locationType || 'in_person') === 'virtual') return '';
  return label || '';
}

// A virtual service's meeting link (location_label) goes into every
// confirmation email, calendar file and Join button, so only an https link
// is stored: never http:, javascript:, data: or text that is not a link.
// MEETING_LINK_RE has the same pattern as the one-off clean-up of older
// links in api/_lib/schema.js (search "meeting_link_removed"), so a link
// that survived the clean-up also saves again.
export const MEETING_LINK_ERROR = 'Use a link that starts with https://';
export const MEETING_LINK_RE = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?#]\S*)?$/i;
export function cleanMeetingLink(value) {
  const s = value == null ? '' : String(value).trim();
  if (!s) return { value: null };
  if (s.length > 500) return { error: 'That meeting link is too long (500 characters at most)' };
  if (!MEETING_LINK_RE.test(s) || !cleanHttpsUrl(s)) return { error: MEETING_LINK_ERROR };
  return { value: s };
}

// Compute the deposit owed for a booking against this service. Accepts
// either a serialized service (camelCase) or a raw row (snake_case).
// Always returns a non-negative 2dp number.
export function depositFor(service, totalPrice) {
  if (!service) return 0;
  const type = service.deposit_type || service.depositType || 'none';
  const amt  = Number(service.deposit_amount ?? service.depositAmount ?? 0);
  const price = Number(totalPrice ?? service.price ?? 0);
  if (!price || type === 'none') return 0;
  if (type === 'percent') {
    const pct = Math.min(100, Math.max(0, amt));
    return Math.round(price * pct) / 100;
  }
  if (type === 'fixed') {
    return Math.min(price, Math.max(0, Math.round(amt * 100) / 100));
  }
  if (type === 'full') {
    return Math.round(price * 100) / 100;
  }
  return 0;
}

// Default reminder schedule in minutes-before-appointment.
// 10080 = 7 days, 2880 = 2 days, 1440 = 1 day, 120 = 2 hours.
export const DEFAULT_REMINDERS = [10080, 2880, 1440, 120];

// Two serializer modes:
//   • owner   (default): full fidelity. Label, notes, color, the
//                        whole event payload.
//   • public  (opts.publicView=true): redacted. Date + window only.
//             Label is always 'Busy', notes/color stripped. Used by
//             the public booking slot picker so personal events
//             never leak ("Doctor visit 2pm" → "Busy 2-3pm").
export function serializeBlock(row, opts = {}) {
  if (!row) return null;
  const publicView = !!opts.publicView;
  const base = {
    id:        row.id,
    date:      row.date instanceof Date ? row.date.toISOString().slice(0, 10) : row.date,
    startMin:  row.start_min,
    endMin:    row.end_min,
  };
  if (publicView) {
    // Never echo the owner's chosen label, notes, color, or
    // blocks_bookings flag. The public widget gets "Busy".
    return { ...base, label: 'Busy' };
  }
  return {
    ...base,
    label:          row.label,
    blocksBookings: row.blocks_bookings !== false,  // legacy rows: undefined → TRUE
    color:          row.color || null,
    notes:          row.notes || null,
    allDay:         !!row.all_day,
  };
}

// Unified appointment payment summary: deposit + collected balance vs the
// appointment total, so owner + client both see whether the whole service
// has been paid. collect_invoice_* fields are only present when the query
// LEFT JOINs the booking's balance invoice (owner calendar + client portal);
// without them it degrades to deposit-only. Returns null for $0 / untotaled
// bookings so callers can skip the line.
export function computeBookingPayment(row) {
  const total = Number(row.booking_total || 0);
  if (total <= 0) return null;
  // A refunded deposit (cancellation policy) is no longer money paid.
  const depositPaid = Math.max(0, +(Number(row.deposit_paid || 0) - Number(row.deposit_refunded_amount || 0)).toFixed(2));
  // Gift-card credit redeemed at booking time is money the business has
  // already collected (when the card was sold) - it MUST count as paid,
  // or every balance surface (owner drawer, client portal, collect
  // link) re-bills the client for value they already handed over.
  const giftCardCredit = +(Number(row.gift_card_credit_cents || 0) / 100).toFixed(2);
  const balancePaid = row.collect_invoice_status === 'paid'
    ? Number(row.collect_invoice_paid_amount ?? (total - depositPaid - giftCardCredit))
    : 0;
  const amountPaid = +(depositPaid + giftCardCredit + balancePaid).toFixed(2);
  return {
    total,
    depositPaid,
    giftCardCredit,
    balancePaid,
    amountPaid,
    balanceDue: Math.max(0, +(total - amountPaid).toFixed(2)),
    fullyPaid: amountPaid >= total - 0.005,
  };
}

// Serializer modes:
//   • default            - the owner's full view.
//   • redactClient: true - the PUBLIC slot grid. Only what the grid
//                          needs to grey out taken slots: id, service,
//                          staff, date, window, recurrence, status.
//                          No client identity, no meeting link, no
//                          money, no notes, no completion/no-show state.
//   • redactMoney: true  - helper mode on the owner endpoints. Helpers
//                          see the schedule but never revenue: every
//                          money field is null and the payment summary
//                          is omitted.
export function serializeBooking(row, opts = {}) {
  if (!row) return null;
  const { redactClient = false, redactMoney = false } = opts;
  const dateStr = row.date instanceof Date ? row.date.toISOString().slice(0, 10) : row.date;
  const cancelledOccurrences = (row.cancelled_occurrences || []).map((d) =>
    d instanceof Date ? d.toISOString().slice(0, 10) : d,
  );
  const recurrenceUntil = row.recurrence_until instanceof Date
    ? row.recurrence_until.toISOString().slice(0, 10)
    : (row.recurrence_until || null);
  if (redactClient) {
    return {
      id:                  row.id,
      serviceId:           row.service_id,
      staffId:             row.staff_id || null,
      date:                dateStr,
      startMin:            row.start_min,
      endMin:              row.end_min,
      cancelledOccurrences,
      recurrenceRule:      row.recurrence_rule || null,
      recurrenceUntil,
      status:              row.cancelled_at ? 'cancelled' : 'booked',
    };
  }
  const money = (v) => (redactMoney ? null : v);
  return {
    id:                  row.id,
    serviceId:           row.service_id,
    clientId:            row.client_id,
    clientName:          row.client_name,
    clientEmail:         row.client_email,
    date:                dateStr,
    startMin:            row.start_min,
    endMin:              row.end_min,
    notes:               row.notes,
    // Owner-only (imports, Ivy). Never sent to helpers or clients.
    privateNotes:        redactMoney ? null : (row.private_notes || null),
    cancelledAt:         row.cancelled_at,
    recurrenceRule:      row.recurrence_rule || null,
    recurrenceUntil,
    cancelledOccurrences,
    clientPackageId:     money(row.client_package_id || null),
    // 'booking' | 'completion' | null: when this booking's package session counts as used.
    packageUseMode:      money(row.client_package_id ? (row.package_use_mode || 'booking') : null),
    staffId:             row.staff_id || null,
    depositRequired:     Number(row.deposit_required || 0),
    depositPaid:         money(Number(row.deposit_paid || 0)),
    depositPaidAt:       money(row.deposit_paid_at || null),
    locationAddress:     row.location_address || null,
    videoRoomUrl:        row.video_room_url || null,
    customFieldValues:   row.custom_field_values || {},
    addOnIds:            row.add_on_ids || [],
    bookingTotal:        money(Number(row.booking_total || 0)),
    giftCardCreditCents: money(Number(row.gift_card_credit_cents || 0)),
    noShowAt:            row.no_show_at || null,
    feeChargedAmount:    money(Number(row.fee_charged_amount || 0)),
    feeChargedKind:      money(row.fee_charged_kind || null),
    feeChargedAt:        money(row.fee_charged_at || null),
    // Cancellation policy bookkeeping (api/_lib/bookingFees.js).
    feeFromDeposit:      money(Number(row.fee_from_deposit_amount || 0)),
    feeChargeError:      money(row.fee_charge_error || null),
    feeInvoiceId:        money(row.fee_invoice_id || null),
    depositRefunded:     money(Number(row.deposit_refunded_amount || 0)),
    depositRefundedAt:   money(row.deposit_refunded_at || null),
    depositRefundError:  money(row.deposit_refund_error || null),
    // Pending / decided deposit refund request (owner approves with one tap).
    depositRefundRequest: redactMoney || !row.deposit_refund_request_status ? null : {
      status:      row.deposit_refund_request_status,
      amount:      Number(row.deposit_refund_request_amount || 0),
      reason:      row.deposit_refund_request_reason || '',
      requestedAt: row.deposit_refund_requested_at || null,
      decidedAt:   row.deposit_refund_decided_at || null,
    },
    cancelledBy:         row.cancelled_by || null,
    source:              row.source || null,
    // 1.0.6 (additive): booked through a rebook link; last "Send rebook link".
    bookedVia:           row.booked_via || null,
    rebookLinkSentAt:    row.rebook_link_sent_at || null,
    tipAmount:           money(Number(row.tip_amount || 0)),
    tipChargedAt:        money(row.tip_charged_at || null),
    completionLog:       row.completion_log || {},
    // Unified deposit + balance payment status. Omitted in helper mode -
    // helpers never see revenue.
    payment:             redactMoney ? undefined : computeBookingPayment(row),
    // 1.0.6 booking requests. 'requested' while the owner has not decided;
    // older apps never see a pending request here (GET /api/calendar puts
    // them in `requests`, not `bookings`), so they cannot misread one.
    status:              row.cancelled_at ? 'cancelled' : (row.requested_at && !row.request_decided_at ? 'requested' : 'confirmed'),
    isRequest:           !!(row.requested_at && !row.request_decided_at && !row.cancelled_at),
    requestedAt:         row.requested_at || null,
    requestExpiresAt:    row.request_expires_at || null,
    requestDecision:     row.request_decision || null,
    requestMessage:      row.request_message || null,
  };
}

// Mint a unique meeting URL for a virtual booking. Jitsi Meet's
// public instance accepts arbitrary room names - we prefix with
// 'ivy-' so the room is namespaced to us, and append a 24-char
// random suffix so the link is unguessable. No API key, no setup.
//
// Owners who want their own conferencing tool can paste a custom
// URL on the booking row post-create; the public booking flow
// always uses what's in the column, never re-mints.
import crypto from 'node:crypto';
export function mintVideoRoomUrl() {
  const token = crypto.randomBytes(18).toString('base64url');
  return `https://meet.jit.si/ivy-${token}`;
}

// The meeting link a new booking should carry for `svc` (a services row
// with location_type + location_label). Virtual services: the owner's own
// link (location_label - "set your own below to override" in the service
// editor) WINS; only when they haven't set one do we mint a per-booking
// Jitsi room. Non-virtual services get null. Both the public booking page
// and owner-side booking creation use this so the success screen, the
// client portal, the owner's event drawer and the confirmation email all
// show the same link.
export function videoRoomUrlForService(svc) {
  if (!svc || (svc.location_type || 'in_person') !== 'virtual') return null;
  // Only an https link is ever copied onto a booking (saves are checked;
  // this guards a row written before that check).
  const own = cleanMeetingLink(svc.location_label).value;
  return own || mintVideoRoomUrl();
}

export const VALID_RECURRENCE = new Set([null, 'weekly', 'biweekly', 'monthly']);

// Intersect two lists of {start, end} windows. Empty/missing inputs yield [].
// Used to combine workspace general availability with a per-service override
// so a service can only restrict, never expand, the bookable hours.
export function intersectWindows(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return [];
  const out = [];
  for (const wa of a) {
    for (const wb of b) {
      const start = Math.max(wa.start, wb.start);
      const end = Math.min(wa.end, wb.end);
      if (start < end) out.push({ start, end });
    }
  }
  return out;
}

// Effective windows for [weekday] given workspace general availability and
// an optional per-service override. When serviceAvailability is null the
// service inherits the workspace windows; when set, the two are intersected.
export function effectiveWindows(workspaceAvailability, serviceAvailability, weekday) {
  const wsWindows = (workspaceAvailability && workspaceAvailability[String(weekday)]) || [];
  if (!serviceAvailability) return wsWindows;
  const svcWindows = serviceAvailability[String(weekday)] || [];
  return intersectWindows(wsWindows, svcWindows);
}

// Returns true if [start, end) sits inside any effective availability window
// for the given weekday. `serviceAvailability` is optional - when present,
// the workspace windows are intersected with the service override.
export function withinAvailability(availability, weekday, start, end, serviceAvailability) {
  const windows = effectiveWindows(availability, serviceAvailability, weekday);
  return windows.some((w) => start >= w.start && end <= w.end);
}

// Resolve a (dateISO, startMin) pair - both in the workspace's wall-clock
// timezone - to a UTC epoch (ms). Critical for the min-notice / horizon
// checks: previously the server treated the pair as UTC, which meant an
// owner in PST testing a 3pm slot tomorrow got rejected at 9pm-tonight-
// PST as "less than 12h" because the server thought "3pm" meant 3pm UTC
// (only ~6h away), not 3pm PST (~18h away).
//
// Two-pass to handle DST transitions cleanly: the offset of `tz` near a
// spring-forward / fall-back boundary depends on the moment, so we
// refine our guess once.
//
// `tz` is an IANA name (e.g. "America/Los_Angeles"). When null/missing -
// matches the legacy behavior - we treat the inputs as UTC.
export function slotEpochMs(dateISO, startMin, tz) {
  if (!dateISO || !Number.isFinite(startMin)) return NaN;
  const [y, m, d] = dateISO.split('-').map(Number);
  const h = Math.floor(startMin / 60);
  const min = startMin % 60;
  const naiveUtcMs = Date.UTC(y, (m || 1) - 1, d, h, min);
  if (!tz) return naiveUtcMs;
  // First-pass offset at the naive UTC moment, then refine at the
  // corrected moment to absorb a DST transition.
  const guess1 = tzOffsetMinutes(naiveUtcMs, tz);
  const corrected = naiveUtcMs - guess1 * 60_000;
  const guess2 = tzOffsetMinutes(corrected, tz);
  return naiveUtcMs - guess2 * 60_000;
}

// Why a start time is outside what a business takes bookings for, or null
// when it is fine: in the past, sooner than the minimum notice, or further
// ahead than the booking horizon (0 = no limit; one extra day of grace
// absorbs clock skew at the edge, as on the booking page). Everything is
// measured from the real moment the slot starts on the BUSINESS's clock,
// never from a calendar date in UTC.
export function bookingWindowRefusal({ dateISO, startMin, tz, nowMs = Date.now(), minNoticeHours = 0, maxAdvanceDays = 0 }) {
  const startMs = slotEpochMs(dateISO, Number(startMin), tz);
  if (!Number.isFinite(startMs) || startMs < nowMs) return { code: 'past' };
  const notice = Math.max(0, Number(minNoticeHours) || 0);
  if (notice > 0 && startMs < nowMs + notice * 3_600_000) {
    return { code: 'notice', label: notice % 24 === 0 ? `${notice / 24} day${notice === 24 ? '' : 's'}` : `${notice} hour${notice === 1 ? '' : 's'}` };
  }
  const horizon = Math.max(0, Number(maxAdvanceDays) || 0);
  if (horizon > 0 && startMs > nowMs + (horizon + 1) * 86_400_000) {
    return { code: 'horizon', label: horizon % 7 === 0 ? `${horizon / 7} week${horizon === 7 ? '' : 's'}` : `${horizon} day${horizon === 1 ? '' : 's'}` };
  }
  return null;
}

// Minutes to ADD to UTC to get wall-clock time in `tz` at the given
// moment. PST (UTC-8) returns -480; CEST (UTC+2) returns 120.
function tzOffsetMinutes(epochMs, tz) {
  if (!tz) return 0;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    const parts = dtf.formatToParts(new Date(epochMs)).reduce((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = p.value;
      return acc;
    }, {});
    const localAsUtcMs = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second),
    );
    return Math.round((localAsUtcMs - epochMs) / 60_000);
  } catch {
    // Unknown tz - fall back to UTC (offset 0). Same legacy behavior.
    return 0;
  }
}

// True when a recurring booking master has an occurrence landing exactly
// on `dateISO`. Recurring bookings store only the master row (first
// occurrence) + a rule; future occurrences are virtual, so the plain
// `date = dateISO` queries below would miss them and double-book the
// owner. This mirrors the stepping the calendar UI uses
// (src/features/calendar/utils.js expandBookings) so server + client agree.
export function recurringOccursOn(master, dateISO) {
  // The database driver returns DATE (and DATE[]) values as Date objects
  // unless the query casts them to text. String(aDate) is "Wed Dec 23 ...",
  // so every date is read through isoDay: a cancelled visit was otherwise
  // never recognised, and its slot stayed blocked.
  const isoDay = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  const rule = master.recurrence_rule;
  const first = isoDay(master.date);
  if (!rule) return first === dateISO;
  if (dateISO < first) return false;
  if (master.recurrence_until && dateISO > isoDay(master.recurrence_until)) return false;
  const cancelled = (master.cancelled_occurrences || []).filter(Boolean).map(isoDay);
  if (cancelled.includes(dateISO)) return false;

  const [y, mo, d] = first.split('-').map(Number);
  let cursor = new Date(Date.UTC(y, mo - 1, d));
  const targetMs = Date.parse(dateISO + 'T00:00:00Z');
  let safety = 0;
  while (cursor.getTime() <= targetMs && safety < 1000) {
    safety += 1;
    if (cursor.toISOString().slice(0, 10) === dateISO) return true;
    if (rule === 'weekly')        cursor = new Date(cursor.getTime() + 7 * 86400000);
    else if (rule === 'biweekly') cursor = new Date(cursor.getTime() + 14 * 86400000);
    else if (rule === 'monthly')  {
      // Clamp to the target month's last day, preserving the SERIES
      // anchor day (`d`, the master's start day-of-month): a booking
      // anchored on the 31st occurs Jan 31 → Feb 28 → Mar 31, instead
      // of setUTCMonth's "Feb 31" → Mar 3 overflow drift.
      const n = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
      const lastDay = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 0)).getUTCDate();
      n.setUTCDate(Math.min(d, lastDay));
      cursor = n;
    }
    else return false;
  }
  return false;
}

// Pull recurring masters whose series window spans `dateISO` and whose
// time overlaps the (buffered) proposed window. Caller filters to those
// that actually have an occurrence on dateISO via recurringOccursOn.
async function overlappingRecurringMasters({ workspaceId, dateISO, startBuf, endBuf }) {
  const { rows } = await sql`
    SELECT id, service_id, start_min, end_min, created_at,
           date::text AS date, recurrence_until::text AS recurrence_until,
           recurrence_rule, cancelled_occurrences
    FROM bookings
    WHERE workspace_id = ${workspaceId}
      AND cancelled_at IS NULL
      AND recurrence_rule IS NOT NULL
      AND date <= ${dateISO}
      AND (recurrence_until IS NULL OR recurrence_until >= ${dateISO})
      AND start_min < ${endBuf} AND end_min > ${startBuf}
  `;
  return rows;
}

// Returns true if the slot collides with any block or active booking on the given date.
// Slot conflict check. Permits group bookings - if serviceId + capacity
// are passed and capacity > 1, multiple bookings of the SAME service in
// the EXACT same start/end window can co-exist up to `capacity`. Any
// other overlap (different service, different exact slot, blocks,
// external busy) still conflicts.
// `travelBufferMin` (minutes) widens the conflict window symmetrically.
// When set, a booking at 9:00–10:00 with a 30-min travel buffer treats
// the slot as effectively reserving 8:30–10:30 of the owner's day -
// keeps mobile providers from accidentally accepting back-to-back
// bookings across town.
export async function hasConflict({ workspaceId, dateISO, start, end, serviceId = null, capacity = 1, excludeBookingId = null, travelBufferMin = 0, bufferMin = 0 }) {
  // Widen the proposed booking's window symmetrically by the total required
  // gap: the workspace's minimum buffer between appointments (bufferMin) +
  // any per-service travel time (travelBufferMin). An existing back-to-back
  // booking/block then counts as a conflict when the gap is too small -
  // this is what bars clients from booking too close to another appointment.
  const buf = Math.max(0, Number(travelBufferMin) || 0) + Math.max(0, Number(bufferMin) || 0);
  const startBuf = Math.max(0, start - buf);
  const endBuf   = Math.min(24 * 60, end + buf);

  // Only blocks with blocks_bookings = TRUE are real conflicts.
  // Informational personal events (blocks_bookings = FALSE) live on
  // the owner's calendar but don't gate bookings - clients can still
  // pick that slot, and the owner is responsible for moving their
  // own event if a booking lands there.
  const blocks = await sql`
    SELECT 1 FROM calendar_blocks
    WHERE workspace_id = ${workspaceId} AND date = ${dateISO}
      AND blocks_bookings = TRUE
      AND start_min < ${endBuf} AND end_min > ${startBuf}
    LIMIT 1
  `;
  if (blocks.rows.length > 0) return true;

  // Inbound external busy times - same hard-block treatment as
  // calendar_blocks.
  const external = await sql`
    SELECT 1 FROM external_busy_blocks
    WHERE workspace_id = ${workspaceId} AND date = ${dateISO}
      AND start_min < ${endBuf} AND end_min > ${startBuf}
    LIMIT 1
  `;
  if (external.rows.length > 0) return true;

  // Bookings overlap rules:
  //   1. Any overlap from a DIFFERENT service → conflict
  //   2. Same-service overlap with DIFFERENT start/end (not exact slot)
  //      → conflict (one therapist, can't run two groups stacked)
  //   3. Same-service, EXACT same slot → allowed up to capacity
  // excludeBookingId lets a reschedule re-validate availability without
  // colliding with itself. The booking we're moving is still in the
  // table at its old slot (we soft-update); ignore it during the check.
  // Note: buffered window applies to OTHER bookings too - ensures the
  // gap respects travel time in both directions.
  const overlapping = excludeBookingId
    ? await sql`
        SELECT service_id, start_min, end_min FROM bookings
        WHERE workspace_id = ${workspaceId} AND date = ${dateISO}
          AND cancelled_at IS NULL
          AND start_min < ${endBuf} AND end_min > ${startBuf}
          AND id <> ${excludeBookingId}
      `
    : await sql`
        SELECT service_id, start_min, end_min FROM bookings
        WHERE workspace_id = ${workspaceId} AND date = ${dateISO}
          AND cancelled_at IS NULL
          AND start_min < ${endBuf} AND end_min > ${startBuf}
      `;
  let sameSlotSameService = 0;
  for (const r of overlapping.rows) {
    const isExactSlot = r.start_min === start && r.end_min === end;
    const isSameService = serviceId && r.service_id === serviceId;
    if (!isSameService || !isExactSlot) return true;
    sameSlotSameService++;
  }

  // Virtual occurrences of recurring bookings that land on this date.
  const recurringMasters = await overlappingRecurringMasters({ workspaceId, dateISO, startBuf, endBuf });
  for (const m of recurringMasters) {
    if (excludeBookingId && m.id === excludeBookingId) continue;
    if (m.date === dateISO) continue; // first occurrence already counted by the date= query above
    if (!recurringOccursOn(m, dateISO)) continue;
    const isExactSlot = m.start_min === start && m.end_min === end;
    const isSameService = serviceId && m.service_id === serviceId;
    if (!isSameService || !isExactSlot) return true;
    sameSlotSameService++;
  }

  return sameSlotSameService >= Math.max(1, Number(capacity) || 1);
}

// Race resolution for concurrent bookings of the same slot.
//
// hasConflict() is a SELECT-then-INSERT check, so two requests for the
// same slot can BOTH pass it before either inserts (a check-then-act
// race) - at scale this double-books. We can't prevent it with a UNIQUE
// / EXCLUDE constraint (existing intentional overlaps via
// skipConflictCheck would make the constraint fail to apply, and the
// Neon HTTP driver can't hold a transaction to serialize), so instead we
// resolve OPTIMISTICALLY: every racer inserts, then calls this to see if
// it lost.
//
// A freshly-inserted booking "loses" iff at least `capacity` CONFLICTING
// bookings rank before it by (created_at, id) - a total, deterministic
// order, so exactly `capacity` winners survive and every later racer
// rolls itself back. Because this runs as its own statement it sees the
// other racers' committed rows. Mirrors hasConflict's overlap rules.
export async function losesBookingRace({
  workspaceId, dateISO, start, end, serviceId = null, capacity = 1,
  bookingId, travelBufferMin = 0, bufferMin = 0,
}) {
  const buf = Math.max(0, Number(travelBufferMin) || 0) + Math.max(0, Number(bufferMin) || 0);
  const startBuf = Math.max(0, start - buf);
  const endBuf   = Math.min(24 * 60, end + buf);
  // "Ranks before us" is decided inside the database, against our own row.
  // It used to compare against the created_at this function was handed: a
  // JavaScript date, which keeps milliseconds where the column keeps
  // microseconds. Two bookings written in the same millisecond then each
  // saw the other as LATER than its own rounded-down time, neither
  // yielded, and both kept the slot.
  const earlier = await sql`
    SELECT b.service_id, b.start_min, b.end_min
      FROM bookings b
      JOIN bookings me ON me.id = ${bookingId}
     WHERE b.workspace_id = ${workspaceId} AND b.date = ${dateISO}
       AND b.cancelled_at IS NULL
       AND b.start_min < ${endBuf} AND b.end_min > ${startBuf}
       AND b.id <> me.id
       AND (b.created_at, b.id) < (me.created_at, me.id)
  `;
  let sameSlotSameService = 0;
  for (const r of earlier.rows) {
    const isExactSlot = r.start_min === start && r.end_min === end;
    const isSameService = serviceId && r.service_id === serviceId;
    if (!isSameService || !isExactSlot) return true;
    sameSlotSameService++;
  }

  // Recurring series occurrences landing on this date that rank before us.
  // Their masters pre-exist (older created_at), so a new single booking on
  // a future occurrence date correctly loses to the established series.
  // Ranked in the database for the same reason as above.
  const { rows: recurringMasters } = await sql`
    SELECT m.id, m.service_id, m.start_min, m.end_min,
           m.date::text AS date, m.recurrence_until::text AS recurrence_until,
           m.recurrence_rule, m.cancelled_occurrences
      FROM bookings m
      JOIN bookings me ON me.id = ${bookingId}
     WHERE m.workspace_id = ${workspaceId}
       AND m.cancelled_at IS NULL
       AND m.recurrence_rule IS NOT NULL
       AND m.date <= ${dateISO}
       AND (m.recurrence_until IS NULL OR m.recurrence_until >= ${dateISO})
       AND m.start_min < ${endBuf} AND m.end_min > ${startBuf}
       AND m.id <> me.id
       AND (m.created_at, m.id) < (me.created_at, me.id)
  `;
  for (const m of recurringMasters) {
    if (m.date === dateISO) continue; // first occurrence already counted by the date= query above
    if (!recurringOccursOn(m, dateISO)) continue;
    const isExactSlot = m.start_min === start && m.end_min === end;
    const isSameService = serviceId && m.service_id === serviceId;
    if (!isSameService || !isExactSlot) return true;
    sameSlotSameService++;
  }

  return sameSlotSameService >= Math.max(1, Number(capacity) || 1);
}


export function isPositiveInt(x, max = 24 * 60) {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= max;
}
