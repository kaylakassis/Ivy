// /api/calendar/public/:slug
//   GET  → public calendar state (settings + services + blocks + bookings,
//          client identities redacted on bookings)
//          plus contactPhone (1.0.5). Slots are computed on the page from
//          this one payload (availability + current bookings + blocks), so
//          there is no date range parameter: every day up to the owner's
//          booking horizon can be shown without another request.
//   POST → create a booking via the public link. Body:
//          { serviceId, date, startMin, endMin, clientName, clientEmail, notes? }
//          A signed-in client can add { clientPackageId } to pay with one
//          session from their package at this business (the name/email
//          then come from their client record; no deposit, no gift card).

import { sql, warmupDbOnce } from '../../_lib/db.js';
import { findClientByEmail } from '../../_lib/clientResolve.js';
import { readBody } from '../../_lib/body.js';
import { createHash } from 'node:crypto';
import {
  enforce, getClientIp, networkOfIp, sharedLimitReached, claimCooldown,
} from '../../_lib/rate-limit.js';
import { checkHumanOptional } from '../../_lib/humanCheck.js';
import { notifyOwnerSafe } from '../../_lib/push.js';
import { publicReviewerName } from '../../_lib/reviews.js';
import { guardVisit, missKey } from '../../_lib/activityWatch.js';
import { buyerIsSignedInAs } from '../../_lib/checkoutIdentity.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { ensureSchemaApplied } from '../../_lib/ensureSchema.js';
import {
  publicSettings, publicService, serializeBlock, serializeBooking,
  hasConflict, losesBookingRace, withinAvailability, depositFor, videoRoomUrlForService,
  slotEpochMs, publicLocationLabel,
} from '../../_lib/calendar.js';
import { findActiveByCode, redeemAtomic } from '../../_lib/giftCards.js';
import { validEmail, requireUser, readSession } from '../../_lib/auth.js';
import { myClientIds } from '../../_lib/clientPortal.js';
import {
  consumeCredit, restoreCredit, packageBlockCode, sendPackageRefusal, refusalForFailedConsume,
  packageUseModeFor,
} from '../../_lib/packages.js';
import { notifyPackageExhausted } from '../../_lib/packageNotify.js';
import { normalizePhone } from '../../_lib/sms.js';
import { notifyNewBooking } from '../../_lib/bookingNotify.js';
import { loadBookingForInvite, calendarLinksFor } from '../../_lib/calendarLinks.js';
import { verifyRebookToken } from '../../_lib/rebook.js';
import { syncOnBookingCreated } from '../../_lib/googleSync.js';
import { attachIntakeForms } from '../../_lib/intake.js';
import { getProvider } from '../../_lib/payments/index.js';
import { appUrl } from '../../_lib/tokens.js';
import { sendClientInvite, inviteNewClientsEnabled } from '../../_lib/clientNotify.js';
import { keepAlive } from '../../_lib/keepAlive.js';
import { fireClientCreatedWorkflows } from '../../_lib/workflows.js';
import { loadWorkspaceAccess, archivedPayload, archivedForbidden } from '../../_lib/businessAccess.js';
import {
  publicPolicy, evaluateAcceptance, refusalBody, recordAcceptance, feeTerms, workspaceCurrency,
} from '../../_lib/cancellationPolicy.js';
import { cardOnFileCheckout } from '../../_lib/bookingFees.js';
import { shopsForBookingPage, resolveShopReferral } from '../../_lib/shops.js';
import {
  requestFieldsFor, depositCardSetupForRequest, notifyOwnerOfRequest, notifyClientOfRequest,
} from '../../_lib/bookingRequests.js';
import {
  joinWaitlist, waitlistSettings, loadOfferByToken, claimOffer, releaseOffer, completeOffer, offerSlotGone,
} from '../../_lib/waitlist.js';
import {
  badRequest, created, methodNotAllowed, notFound, ok, serverError,
} from '../../_lib/json.js';
import { hostShowsWorkspace } from '../../_lib/customDomains.js';

// What one visitor may do. `net` is the visitor's network (one IPv4
// address, or the /64 an IPv6 customer is handed), so sending each request
// from a different address of the same connection changes nothing.
//
// The numbers every visitor of one business shares (readsBusyAt, busyAt) never refuse
// anybody: three or four addresses could use them up and close the page
// to everyone else. Past them the page is "busy" and each single network
// gets a smaller allowance of its own at that business, which a real
// visitor never reaches and which leaves everyone else untouched.
export const BOOKING_LIMITS = {
  readsPerNet: 60, readsBusyAt: 240, readsPerNetWhenBusy: 20, readsWindow: 600,
  // Bookings an hour: anyone; then callers we know nothing about (no
  // person check from the page, not signed in), by the hour and the day.
  perNet: 10, unknownPerNet: 3, unknownPerNetDay: 6,
  busyAt: 30, perNetWhenBusy: 3, unknownPerNetWhenBusy: 1,
  // The one number that does refuse: bookings an hour at one business from
  // people who are not signed in, counted only once the page is busy and
  // only for requests the allowances above let through. A handful of
  // addresses cannot get near it (it takes dozens, all hour), and without
  // it a large flood could fill a calendar without end. Signed-in clients
  // can still book past it.
  floodAt: 120,
  // Bookings in one typed email address's name (each one emails it).
  perEmail: 10, perEmailDay: 20,
};

// Once a day at most: tell the owner their page is unusually busy, so
// bookings nobody real made do not sit unnoticed in the calendar.
async function tellOwnerPageIsBusy(workspaceId) {
  try {
    const c = await claimCooldown(`book:busy-alert:${workspaceId}`, 24 * 3600);
    if (!c.claimed) return;
    notifyOwnerSafe({
      workspaceId, type: 'bookings',
      payload: {
        title: 'Your booking page is unusually busy',
        body: `More than ${BOOKING_LIMITS.busyAt} booking attempts came in during the last hour. Have a look at your calendar and cancel any booking you do not recognise.`,
        url: '/calendar', tag: 'booking-page-busy',
      },
    });
  } catch { /* the booking itself must not fail over a notice */ }
}

export default async function handler(req, res) {
  if (!requireSameOrigin(req, res)) return;
  // Public endpoint never goes through requireUser (which warms the DB
  // on login). A viral booking link is often the FIRST hit on a
  // cold-started / Neon-autosuspended instance — wake the connection
  // before the schema probe + queries so we don't hard-500 the visitor.
  // Memoized per instance, so warm instances pay ~nothing.
  await warmupDbOnce();
  // Public endpoint never goes through requireUser, so bootstrap the
  // schema here on cold-start to self-heal columns/tables added in
  // recent deploys (e.g. services.visibility).
  await ensureSchemaApplied();
  if (req.method === 'GET')  return getCalendar(req, res);
  if (req.method === 'POST') return createBooking(req, res);
  return methodNotAllowed(res, ['GET', 'POST']);
}

async function getCalendar(req, res) {
  try {
    const slug = (req.query.slug || '').toString().toLowerCase();
    if (!slug) return notFound(res);

    // Throttle scraping + slug enumeration. The booking response leaks
    // workspace existence, service catalog with prices, and occupied
    // time-slots (= revenue/occupancy intelligence) so unauthenticated
    // bulk reads need a cap. The numbers are generous enough that a
    // real visitor refreshing the page never hits them.
    const ip = getClientIp(req);
    const L = BOOKING_LIMITS;
    if (await enforce(req, res, [{ key: `bookget:ip:${ip}`, max: L.readsPerNet, windowSeconds: L.readsWindow }])) return;
    // The page's own total is a signal, not a gate (BOOKING_LIMITS): past
    // it, only a network that keeps re-reading THIS page is slowed.
    if (await sharedLimitReached({ key: `bookget:slug:${slug}`, max: L.readsBusyAt, windowSeconds: L.readsWindow })
      && await enforce(req, res, [{ key: `bookget:busy:${networkOfIp(ip)}|${slug}`, max: L.readsPerNetWhenBusy, windowSeconds: L.readsWindow }])) return;

    const settings = await sql`
      SELECT cs.* FROM calendar_settings cs
        -- Deleted accounts' booking pages go dark (soft-delete leaves
        -- the workspace row behind).
        JOIN workspaces w ON w.id = cs.workspace_id
        JOIN users u ON u.id = w.owner_id AND u.deleted_at IS NULL
      WHERE cs.slug = ${slug}
    `;
    // One network opening hundreds of different businesses (or trying
    // hundreds of names) is collecting a list, not booking.
    if (await guardVisit(req, res, settings.rows[0]?.workspace_id || missKey(slug))) return;
    if (settings.rows.length === 0) return notFound(res, 'No booking page for that handle');
    const s = settings.rows[0];
    // On a business's own connected domain, only that business's booking
    // page opens (api/_lib/customDomains.js).
    if (!(await hostShowsWorkspace(req, s.workspace_id))) return notFound(res, 'No booking page for that handle');

    // Subscription lapsed: the page is archived. 200 with the archived
    // marker and nothing else - no services, slots or bookings leak.
    const access = await loadWorkspaceAccess(s.workspace_id);
    if (!access.active && !access.everActive) return notFound(res, 'No booking page for that handle');
    if (!access.active) return ok(res, archivedPayload(access));

    // Everything below is independent of everything else, so it is asked for
    // in one go. Asked one after another, a visitor waited for about sixteen
    // database round trips in a row; that is slow whenever the database is
    // not right next to the server (measured: about 1.5s per visit at 80ms
    // a round trip, against about 0.4s this way).
    const wsId = s.workspace_id;
    const soft = (promise, label) => promise.catch((e) => {
      if (label) console.error(`[calendar/public] ${label}:`, e.message);
      return null;
    });
    const [ws, services, blocks, bookings, external, agg, recent, mships, pkgs, progs, fsRow, cancellationPolicy, shops] = await Promise.all([
      // The workspace's business_type + website handle, so the page can show
      // a "Visit our shop" button when the owner doesn't take appointments.
      // Best-effort: defaults keep the page working if this read fails.
      soft(sql`
        SELECT w.business_type, web.handle
          FROM workspaces w
          LEFT JOIN websites web ON web.workspace_id = w.id
         WHERE w.id = ${wsId} LIMIT 1
      `),
      // Public booking page hides 'only_me' services entirely (they're
      // drafts the owner doesn't want anyone to see) but keeps 'private'
      // ones - clients with a direct link/share can still book those.
      sql`
        SELECT * FROM services
        WHERE workspace_id = ${wsId}
          AND visibility != 'only_me'
        ORDER BY display_order, created_at
      `,
      // Only blocks that ACTUALLY gate bookings. Informational personal
      // events (blocks_bookings = FALSE) are owner-private - they never
      // appear on the public slot picker.
      sql`
        SELECT * FROM calendar_blocks
        WHERE workspace_id = ${wsId}
          AND blocks_bookings = TRUE
          -- Only what the slot grid can still use. The owner's whole
          -- history of time off is not a visitor's business.
          AND date >= CURRENT_DATE - 1
        ORDER BY date, start_min
      `,
      // Only what the slot grid can still use: from yesterday on, plus
      // recurring masters whose series is still running (their first
      // occurrence may be long past). History never leaves the server.
      sql`
        SELECT id, service_id, staff_id, date, start_min, end_min, cancelled_at,
               recurrence_rule, recurrence_until, cancelled_occurrences
          FROM bookings
         WHERE workspace_id = ${wsId} AND cancelled_at IS NULL
           AND (
             date >= CURRENT_DATE - 1
             OR (recurrence_rule IS NOT NULL AND (recurrence_until IS NULL OR recurrence_until >= CURRENT_DATE - 1))
           )
         ORDER BY date, start_min
      `,
      // External busy times (e.g. Google Cal personal events) are merged
      // into the blocks list with a label of "Busy" so the slot picker
      // greys them out without leaking the real event title. Server-side
      // hasConflict() already checks external_busy_blocks, so the UI
      // rendering is just for honesty in the slot grid.
      sql`
        SELECT id, date, start_min, end_min FROM external_busy_blocks
        WHERE workspace_id = ${wsId} AND date >= CURRENT_DATE
        ORDER BY date, start_min
      `,
      // Reviews - the on-page social proof + the JSON-LD structured data we
      // inject for SEO. The aggregate covers every visible review; "recent"
      // caps at 12 so the payload stays small.
      sql`SELECT COUNT(*)::int AS n,
                 ROUND(AVG(rating)::numeric, 2)::float AS avg
            FROM reviews
            WHERE workspace_id = ${wsId} AND status = 'visible'`,
      sql`SELECT id, reviewer_name, rating, text, owner_response, created_at
            FROM reviews
            WHERE workspace_id = ${wsId} AND status = 'visible'
            ORDER BY created_at DESC LIMIT 12`,
      // Active membership tiers visitors can join. Only active rows with a
      // Stripe price (genuinely buyable) - a tier without one is still the
      // owner's draft.
      sql`
        SELECT id, name, description, price_cents, interval, perks, display_order
          FROM memberships
         WHERE workspace_id = ${wsId}
           AND active = TRUE
           AND stripe_price_id IS NOT NULL
         ORDER BY display_order ASC, created_at ASC
      `,
      // Active public packages. 'private'/'only_me' are owner-sold flows
      // (assigned client-by-client). No pre-provisioned Stripe price is
      // needed - a one-time price is minted at checkout.
      sql`
        SELECT id, name, description, service_ids, session_count, price, expiry_days
          FROM packages
         WHERE workspace_id = ${wsId}
           AND active = TRUE
           AND visibility = 'public'
         ORDER BY created_at ASC
      `,
      // Published programs (courses, plans, paid communities) - bought from
      // the booking page too; checkout is /api/programs/checkout.
      soft(sql`
        SELECT id, title, description, price_cents, billing, access_days, community_enabled,
               (SELECT COUNT(*)::int FROM program_items i WHERE i.program_id = p.id AND i.deleted_at IS NULL) AS items
          FROM programs p WHERE workspace_id = ${wsId} AND status = 'published' ORDER BY created_at ASC`, 'programs skipped'),
      // Gift cards are sold through the business's connected card processor.
      // Only offer "Buy a gift card" when the business can take the payment.
      soft(sql`
        SELECT stripe_connect_user_id, stripe_secret_encrypted
          FROM finance_settings WHERE workspace_id = ${wsId} LIMIT 1
      `, 'gift card availability skipped'),
      // The owner's cancellation policy, always the latest version.
      publicPolicy(wsId).catch(() => null),
      // Published shop pages this business is listed on.
      shopsForBookingPage(wsId),
    ]);
    const businessType = ws?.rows[0]?.business_type || 'both';
    const websiteHandle = ws?.rows[0]?.handle || null;
    // publicView: redacts the owner-private fields (label/notes/color)
    // and forces every block's display label to "Busy". Even if the
    // owner accidentally named a block "Dentist 3pm", the public
    // widget shows "Busy 3pm-4pm".
    const blocksOut = blocks.rows.map((b) => serializeBlock(b, { publicView: true }));
    for (const b of external.rows) {
      blocksOut.push({
        id: 'ext_' + b.id,
        date: b.date instanceof Date ? b.date.toISOString().slice(0, 10) : b.date,
        startMin: b.start_min,
        endMin: b.end_min,
        label: 'Busy',
      });
    }

    const reviewSummary = {
      count: agg.rows[0]?.n || 0,
      avg:   agg.rows[0]?.avg || null,
      recent: recent.rows.map((r) => ({
        id: r.id,
        reviewerName: publicReviewerName(r.reviewer_name),
        rating: r.rating,
        text: r.text || '',
        ownerResponse: r.owner_response || null,
        createdAt: r.created_at,
      })),
    };

    const membershipsOut = mships.rows.map((r) => ({
      id:          r.id,
      name:        r.name,
      description: r.description || '',
      priceCents:  Number(r.price_cents || 0),
      interval:    r.interval,
      perks:       r.perks || [],
    }));

    const packagesOut = pkgs.rows.map((r) => ({
      id:           r.id,
      name:         r.name,
      description:  r.description || '',
      serviceIds:   r.service_ids || [],
      sessionCount: Number(r.session_count || 0),
      price:        Number(r.price || 0),
      expiryDays:   r.expiry_days == null ? null : Number(r.expiry_days),
    }));

    const programsOut = progs ? progs.rows.map((r) => ({ id: r.id, title: r.title, description: r.description || '', priceCents: Number(r.price_cents) || 0, billing: r.billing, accessDays: r.access_days == null ? null : Number(r.access_days), communityEnabled: !!r.community_enabled, items: r.items })) : [];
    const giftCardsAvailable = !!(fsRow?.rows[0]?.stripe_connect_user_id || fsRow?.rows[0]?.stripe_secret_encrypted);

    return ok(res, {
      calendar: {
        giftCardsAvailable,
        settings: publicSettings(s),
        services: services.rows.map((r) => {
          const out = publicService(r);
          out.locationLabel = publicLocationLabel(out.locationType, out.locationLabel);
          return out;
        }),
        blocks:   blocksOut,
        bookings: bookings.rows.map((r) => serializeBooking(r, { redactClient: true })),
        reviews:  reviewSummary,
        memberships: membershipsOut,
        packages: packagesOut,
        programs: programsOut,
        businessType,
        websiteHandle,
        // Header phone (1.0.5 page; older pages ignore it). Deliberately
        // null: the only phone on file is the invoice contact block, which
        // owners wrote for clients they bill, not for anyone on the
        // internet. Fill this only from an explicit "show my phone on my
        // booking page" choice.
        contactPhone: null,
        // The owner's cancellation policy (1.0.5+ pages; older pages ignore
        // it). Always the latest version. null = none written yet.
        cancellationPolicy,
        // Published shop pages this business is listed on (1.0.6+ pages show
        // "Part of {Shop}"; older pages ignore it).
        shops,
      },
    });
  } catch (err) {
    return serverError(res, err);
  }
}

async function createBooking(req, res) {
  try {
    const slug = (req.query.slug || '').toString().toLowerCase();
    const body = await readBody(req);

    // Anyone can call this without an account, so who is calling decides
    // how much they may do (BOOKING_LIMITS).
    //
    // The person check (api/_lib/humanCheck.js): the page sends a signed
    // "opened at" token and a hidden field nobody fills. A filled field or
    // a bad token is a script and is refused. NO token is not refused: app
    // builds already on people's phones and pages left open in a browser
    // cannot send one. Such a caller is "unknown" unless it is signed in,
    // and gets a much smaller allowance instead.
    const human = checkHumanOptional(req, body);
    if (!human.ok) return badRequest(res, human.message, { code: human.code });
    const L = BOOKING_LIMITS;
    const net = networkOfIp(getClientIp(req));
    const unknown = !human.verified && !readSession(req)?.sub;
    const blocked = await enforce(req, res, [
      { key: `book:ip:${net}`, max: L.perNet, windowSeconds: 60 * 60 },
      ...(unknown ? [
        { key: `book:unknown:${net}`, max: L.unknownPerNet, windowSeconds: 60 * 60 },
        { key: `book:unknown-day:${net}`, max: L.unknownPerNetDay, windowSeconds: 24 * 60 * 60 },
      ] : []),
    ]);
    if (blocked) return;
    // The business's own total never refuses a visitor. Past it, each
    // network gets a small allowance of its own at this business.
    const busy = await sharedLimitReached({ key: `book:slug:${slug}`, max: L.busyAt, windowSeconds: 60 * 60 });
    if (busy && await enforce(req, res, [{
      key: `book:busy:${net}|${slug}`, max: unknown ? L.unknownPerNetWhenBusy : L.perNetWhenBusy, windowSeconds: 60 * 60,
    }])) return;
    // The ceiling for a flood from very many addresses (BOOKING_LIMITS.floodAt).
    if (busy && !readSession(req)?.sub
      && await enforce(req, res, [{ key: `book:flood:${slug}`, max: L.floodAt, windowSeconds: 60 * 60 }])) return;

    // Resolve workspace by slug.
    const settingsRows = await sql`
      SELECT cs.workspace_id, cs.availability, cs.slot_minutes, cs.min_notice_hours, cs.slot_fit_service, cs.buffer_minutes, cs.max_advance_days, cs.timezone,
             cs.request_hold_hours, cs.waitlist_enabled, cs.waitlist_auto_fill, cs.waitlist_offer_hours
      FROM calendar_settings cs
        JOIN workspaces w ON w.id = cs.workspace_id
        JOIN users u ON u.id = w.owner_id AND u.deleted_at IS NULL
      WHERE cs.slug = ${slug}
    `;
    if (settingsRows.rows.length === 0) return notFound(res, 'Booking page not found');
    const { workspace_id: workspaceId, availability, slot_minutes: slotMinutes } = settingsRows.rows[0];
    // Archived business: no new bookings or waitlist joins.
    const access = await loadWorkspaceAccess(workspaceId);
    if (!access.active) return archivedForbidden(res);
    if (busy) await tellOwnerPageIsBusy(workspaceId);
    const minNoticeHours = Math.max(0, Number(settingsRows.rows[0].min_notice_hours ?? 24));
    const slotFitService = !!settingsRows.rows[0].slot_fit_service;
    const bufferMinutes = Math.max(0, Number(settingsRows.rows[0].buffer_minutes || 0));
    const maxAdvanceDays = Math.max(0, Number(settingsRows.rows[0].max_advance_days ?? 60));
    const workspaceTz = settingsRows.rows[0].timezone || null;
    const settingsRow = settingsRows.rows[0];

    // Validate inputs.
    const date = (body.date || '').toString();
    const start = Number(body.startMin);
    const end = Number(body.endMin);
    const serviceId = (body.serviceId || '').toString();
    let clientName = (body.clientName || '').toString().trim().slice(0, 120);
    let clientEmail = (body.clientEmail || '').toString().trim().toLowerCase();
    const clientPackageId = body.clientPackageId ? String(body.clientPackageId) : null;
    const notes = body.notes ? String(body.notes).slice(0, 1000) : null;
    // 1.0.6: a booking made through a signed rebook link (api/_lib/rebook.js)
    // is marked booked_via = 'rebook' for the dashboard's "Rebooked via
    // link" count. The token must be valid and for THIS business; anything
    // else is ignored (the booking still goes through as a normal one).
    const rebookToken = body.rebook ? verifyRebookToken(String(body.rebook).slice(0, 600)) : null;
    // Phone is optional - only normalized if the field was non-empty so
    // bookings without phones still succeed.
    let clientPhone = null;
    if (body.clientPhone) {
      clientPhone = normalizePhone(body.clientPhone);
      if (!clientPhone) return badRequest(res, 'Phone number is not a valid format');
    }
    const smsConsent = !!body.smsConsent && !!clientPhone;
    // Waitlist branch: client wants to queue for this slot instead of
    // (or after) failing a booking attempt against a full slot.
    const wantsWaitlist = !!body.joinWaitlist;
    // A one-tap claim link from a waitlist offer (api/_lib/waitlist.js).
    const claimToken = body.waitlistClaimToken ? String(body.waitlistClaimToken).slice(0, 200) : null;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return badRequest(res, 'date must be YYYY-MM-DD');
    if (!Number.isInteger(start) || start < 0 || start >= 24 * 60) return badRequest(res, 'invalid startMin');
    if (!Number.isInteger(end) || end <= start || end > 24 * 60) return badRequest(res, 'invalid endMin');
    // The START must sit on the booking grid. (The DURATION is validated
    // separately against service + add-ons below - it does NOT have to be a
    // multiple of the slot size, e.g. a 45-min consult on a 30-min grid.)
    // In fixed-grid mode the start aligns to slot_minutes (so e.g. a
    // top-of-the-hour rule is enforced); in fit-to-service mode starts are
    // duration-stepped, so we only guard against off-grid garbage (5-min floor).
    const alignTo = slotFitService ? 5 : slotMinutes;
    if (alignTo > 0 && start % alignTo !== 0) {
      return badRequest(res, `Start time must align to ${alignTo}-minute increments`);
    }
    if (!serviceId) return badRequest(res, 'Pick a service');

    // Paying with a package session: only the signed-in client who owns
    // the package at THIS business can spend it. Their client record
    // supplies the name + email (the form may be hidden).
    let pkgRow = null;
    if (clientPackageId) {
      if (!/^[0-9a-fA-F-]{36}$/.test(clientPackageId)) return badRequest(res, 'Invalid package');
      if (wantsWaitlist) return badRequest(res, 'Join the waitlist without a package. You can use it when a spot opens.');
      if (body.giftCardCode) return badRequest(res, 'Use either a package session or a gift card, not both.');
      const user = await requireUser(req, res);
      if (!user) return;
      const mine = (await myClientIds(user)).filter((m) => m.workspaceId === workspaceId);
      const mineIds = mine.map((m) => m.clientId);
      const found = mineIds.length === 0 ? { rows: [] } : await sql.query(
        `SELECT cp.*, c.name AS client_name, c.email AS client_email
           FROM client_packages cp JOIN clients c ON c.id = cp.client_id
          WHERE cp.id = $1 AND cp.workspace_id = $2 AND cp.client_id = ANY($3)`,
        [clientPackageId, workspaceId, mineIds],
      );
      pkgRow = found.rows[0] || null;
      if (!pkgRow) return sendPackageRefusal(res, { code: 'package_not_found', cp: null, status: 404 });
      const code = packageBlockCode(pkgRow, serviceId);
      if (code) return sendPackageRefusal(res, { code, cp: pkgRow });
      clientName = (pkgRow.client_name || clientName || '').slice(0, 120);
      clientEmail = (pkgRow.client_email || clientEmail || '').toLowerCase();
    }

    // Claiming a waitlist offer: the link is the identity. The offer must be
    // this business's, still open, and for exactly this time.
    let claim = null;
    if (claimToken) {
      if (pkgRow || wantsWaitlist) return badRequest(res, 'This link books the offered time directly.');
      const offer = await loadOfferByToken(claimToken);
      if (!offer || offer.workspace_id !== workspaceId) return badRequest(res, 'That link is not valid.');
      if (offer.state === 'claimed') return res.status(409).json({ error: 'This spot was already booked.', claimState: 'claimed' });
      if (offer.state !== 'open') return res.status(410).json({ error: 'This link has expired. The spot went to the next person on the list.', claimState: offer.state });
      const offerDate = offer.date instanceof Date ? offer.date.toISOString().slice(0, 10) : String(offer.date).slice(0, 10);
      if (offer.service_id !== serviceId || offerDate !== date || Number(offer.start_min) !== start) {
        return badRequest(res, 'This link is for a different time.');
      }
      claim = offer;
      clientName = (offer.client_name || clientName || '').slice(0, 120);
      clientEmail = String(offer.client_email || clientEmail || '').toLowerCase();
      if (!clientPhone && offer.client_phone) clientPhone = offer.client_phone;
    }

    if (!clientName) return badRequest(res, 'Your name is required');
    if (!validEmail(clientEmail)) return badRequest(res, 'A valid email is required');

    // Is the caller signed in as the person this booking is for? A typed
    // email proves nothing (api/_lib/checkoutIdentity.js). It decides what
    // the booking may touch on that client's record, their card on file
    // included (bookings.booker_verified).
    const signedIn = await buyerIsSignedInAs(req, clientEmail);
    const bookerVerified = !!pkgRow || signedIn;
    // Every booking emails the address it was made for. Cap how many can
    // be made in one address's name by people who are not that person.
    if (!bookerVerified) {
      const emailKey = createHash('sha256').update(clientEmail).digest('hex').slice(0, 32);
      if (await enforce(req, res, [
        { key: `book:to:${emailKey}`, max: L.perEmail, windowSeconds: 60 * 60 },
        { key: `book:to-day:${emailKey}`, max: L.perEmailDay, windowSeconds: 24 * 60 * 60 },
      ])) return;
    }

    // Verify service belongs to this workspace and duration matches.
    // Reject bookings on 'only_me' services (drafts the owner shouldn't
    // be receiving bookings for); 'private' is bookable by direct link.
    const svcRows = await sql`
      SELECT id, name, duration_minutes, capacity, price, deposit_type, deposit_amount,
             location_type, location_label, travel_buffer_minutes,
             custom_fields, add_ons, visibility, availability,
             cancellation_fee_amount, cancellation_window_hours, no_show_fee_amount, require_approval
        FROM services
       WHERE id = ${serviceId} AND workspace_id = ${workspaceId}
    `;
    if (svcRows.rows.length === 0) return badRequest(res, 'Unknown service');
    if (svcRows.rows[0].visibility === 'only_me') {
      return badRequest(res, 'This service is not available to book.');
    }
    const svc = svcRows.rows[0];
    const serviceCapacity = Math.max(1, Number(svc.capacity) || 1);
    const locationType  = svc.location_type || 'in_person';
    const travelBuffer  = Number(svc.travel_buffer_minutes || 0);

    // Add-ons: validate every requested add-on belongs to this
    // service and pull its price + duration delta. Selected add-ons
    // extend the slot duration, so the requested (end - start) must
    // equal service.duration + sum(add-on durations).
    const requestedAddOnIds = Array.isArray(body.addOnIds) ? body.addOnIds.map(String) : [];
    const availableAddOns = Array.isArray(svc.add_ons) ? svc.add_ons : [];
    const selectedAddOns = [];
    for (const id of requestedAddOnIds) {
      const found = availableAddOns.find((a) => a.id === id);
      if (!found) return badRequest(res, `Unknown add-on: ${id}`);
      selectedAddOns.push(found);
    }
    const addOnDuration = selectedAddOns.reduce((s, a) => s + Number(a.durationMinutes || 0), 0);
    const expectedDuration = svc.duration_minutes + addOnDuration;
    if ((end - start) !== expectedDuration) {
      return badRequest(res, 'Slot duration does not match service + add-ons');
    }
    const addOnTotal = selectedAddOns.reduce((s, a) => s + Number(a.price || 0), 0);
    // A package session covers the service itself; add-ons are still
    // paid for at the appointment.
    const bookingTotal = (pkgRow ? 0 : Number(svc.price || 0)) + addOnTotal;

    // Custom intake fields: validate required fields present, types ok.
    const customFields = Array.isArray(svc.custom_fields) ? svc.custom_fields : [];
    const customValues = (body.customFieldValues && typeof body.customFieldValues === 'object')
      ? body.customFieldValues : {};
    const cleanedCustomValues = {};
    for (const f of customFields) {
      const raw = customValues[f.id];
      const isEmpty = raw == null || raw === '' || (Array.isArray(raw) && raw.length === 0);
      if (f.required && isEmpty) {
        return badRequest(res, `"${f.label || f.id}" is required`);
      }
      if (isEmpty) continue;
      let val = raw;
      if (f.type === 'number') {
        const n = Number(raw);
        if (!Number.isFinite(n)) return badRequest(res, `"${f.label || f.id}" must be a number`);
        val = n;
      } else if (f.type === 'select') {
        const opts = Array.isArray(f.options) ? f.options : [];
        if (opts.length > 0 && !opts.includes(String(raw))) {
          return badRequest(res, `"${f.label || f.id}" must be one of: ${opts.join(', ')}`);
        }
        val = String(raw);
      } else if (f.type === 'checkbox') {
        val = !!raw;
      } else {
        val = String(raw).slice(0, 4000);
      }
      cleanedCustomValues[f.id] = val;
    }

    // Recompute deposit using the booking total (service + add-ons),
    // not just service.price - owners expect a 25% deposit on a $200
    // service+add-on combo to be $50, not $50 of just the service.
    let depositRequired = pkgRow ? 0 : depositFor(svc, bookingTotal);

    // Optional gift card application. Resolved up-front (before insert)
    // so we know how much credit to apply + how much deposit remains
    // after the credit. If the credit covers the whole deposit, we
    // skip the Stripe Checkout entirely.
    const giftCardCode = body.giftCardCode ? String(body.giftCardCode) : null;
    let giftCardRow = null;
    let giftCardCreditCents = 0;
    if (giftCardCode) {
      giftCardRow = await findActiveByCode(workspaceId, giftCardCode);
      if (!giftCardRow) return badRequest(res, "That gift card code isn't valid (or has been used up).");
      // Apply the lesser of (gift card balance, booking total) - owners
      // collect the rest from the client either at the chair (no deposit
      // required) or via a reduced deposit + balance-due-at-session.
      const totalCents = Math.round(Number(bookingTotal) * 100);
      giftCardCreditCents = Math.min(Number(giftCardRow.balance_cents), totalCents);
    }
    // Reduce the deposit by the gift card credit (never below zero).
    if (giftCardCreditCents > 0) {
      const depositCents = Math.round(Number(depositRequired) * 100);
      const reducedCents = Math.max(0, depositCents - giftCardCreditCents);
      depositRequired = reducedCents / 100;
    }

    // Mobile-service address capture. Required at booking time so the
    // owner knows where to go. Saved on the client row so subsequent
    // bookings pre-fill it.
    let locationAddress = null;
    if (locationType === 'mobile') {
      locationAddress = (body.locationAddress || '').toString().trim().slice(0, 500);
      if (!locationAddress) return badRequest(res, "Please share where we should come for this service.");
    }

    // Don't allow booking in the past, and honor the workspace's minimum
    // advance-notice window (default 24h; 0 = same-day allowed). The past
    // floor applies even when notice is 0.
    //
    // `(date, start)` is in the WORKSPACE'S wall-clock time, not UTC.
    // Before this change we built slotStart as new Date(date + 'T00:00:00Z')
    // which interpreted both as UTC - fine for UTC owners, broken for
    // anyone else (PST owner setting "3pm tomorrow" got compared as if
    // the slot were 3pm UTC, only ~6h away instead of ~18h away).
    const now = new Date();
    const slotStartMs = slotEpochMs(date, start, workspaceTz);
    if (slotStartMs < now.getTime() - 60 * 1000) {
      return badRequest(res, 'That time has passed');
    }
    // A waitlist claim fills a spot that just opened, often inside the notice
    // window and that is the point; the past check above still applies.
    if (!claim && minNoticeHours > 0 && slotStartMs < now.getTime() + minNoticeHours * 3600 * 1000) {
      const noticeLabel = minNoticeHours % 24 === 0
        ? `${minNoticeHours / 24} day${minNoticeHours === 24 ? '' : 's'}`
        : `${minNoticeHours} hour${minNoticeHours === 1 ? '' : 's'}`;
      return badRequest(res, `This business requires booking at least ${noticeLabel} in advance.`);
    }
    // Booking horizon: clients can't book further out than the owner allows
    // (0 = no limit). One extra day of grace absorbs viewer/server timezone
    // skew at the edge.
    if (!claim && maxAdvanceDays > 0 && slotStartMs > now.getTime() + (maxAdvanceDays + 1) * 86400 * 1000) {
      const horizonLabel = maxAdvanceDays % 7 === 0
        ? `${maxAdvanceDays / 7} week${maxAdvanceDays === 7 ? '' : 's'}`
        : `${maxAdvanceDays} day${maxAdvanceDays === 1 ? '' : 's'}`;
      return badRequest(res, `This business only takes bookings up to ${horizonLabel} in advance.`);
    }

    // Availability + conflict check. Per-service availability narrows the
    // bookable hours (e.g. "Strength training 5–8pm only") on top of the
    // workspace general availability.
    const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
    if (!withinAvailability(availability, weekday, start, end, svc.availability || null)) {
      return badRequest(res, 'That slot is outside booking hours');
    }

    // Cancellation policy switch: a current page must send the ticked box
    // (policyAccepted: true + the version it showed). An older app that
    // cannot show the box still books; the record says so.
    const policyCheck = await evaluateAcceptance({ workspaceId, body });
    if (policyCheck.decision === 'refused' || policyCheck.decision === 'changed') {
      return res.status(policyCheck.status).json(refusalBody(policyCheck));
    }
    const policyTerms = policyCheck.required
      ? feeTerms({
        service: svc, bookingTotal, currency: await workspaceCurrency(workspaceId), settings: policyCheck.settings,
        depositRequired: depositFor(svc, bookingTotal),
        appointment: { date, startMin: start, endMin: end, timezone: workspaceTz },
      })
      : null;
    const policyStatus = policyCheck.decision === 'accepted' ? 'accepted' : 'not_accepted_older_app';

    if (wantsWaitlist) {
      // A waitlist entry instead of a booking (api/_lib/waitlist.js): one
      // exact slot, or flexible preferences (days + a time window). Caps and
      // duplicates are handled there. Allowed even when the slot is free.
      if (!waitlistSettings(settingsRow).enabled) {
        return badRequest(res, 'This business is not taking waitlist sign-ups right now.');
      }
      const joined = await joinWaitlist({
        workspaceId, serviceId, clientName, clientEmail, clientPhone, smsConsent,
        date, startMin: start, endMin: end, notes,
        flexible: !!body.waitlistFlexible,
        preferredDays: body.preferredDays,
        preferredStartMin: body.preferredStartMin,
        preferredEndMin: body.preferredEndMin,
      });
      if (joined.error) return res.status(joined.status || 400).json({ error: joined.error });
      if (joined.alreadyJoined) {
        return created(res, { waitlist: { id: joined.entry.id, alreadyJoined: true } });
      }
      if (policyCheck.required) {
        await recordAcceptance({
          workspaceId, clientId: joined.entry.client_id || null, bookingId: null, policy: policyCheck.policy,
          status: policyStatus, source: 'waitlist', req, name: clientName, email: clientEmail,
          terms: { ...policyTerms, waitlistEntryId: joined.entry.id },
        });
      }
      return created(res, { waitlist: { id: joined.entry.id, alreadyJoined: false, flexible: !!joined.entry.flexible } });
    }

    if (await hasConflict({
      workspaceId, dateISO: date, start, end, serviceId,
      capacity: serviceCapacity, travelBufferMin: travelBuffer, bufferMin: bufferMinutes,
    })) {
      if (claim) {
        // The spot was taken by someone else before the tap: the offer is
        // over; the person stays on the list for the next opening.
        await offerSlotGone({ offerId: claim.id, workspaceId }).catch(() => {});
        return res.status(409).json({ error: 'Sorry, that spot was just taken. You are still on the waitlist.', claimState: 'slot_gone' });
      }
      return badRequest(res, serviceCapacity > 1
        ? 'That class just filled up - please pick another time'
        : 'That slot was just taken - please pick another time');
    }
    // First to tap gets it: one atomic flip on the offer. The loser sees a
    // plain message and keeps their place on the list.
    if (claim) {
      const won = await claimOffer({ offerId: claim.id, workspaceId });
      if (!won) return res.status(409).json({ error: 'Someone else just took this spot. You are still on the waitlist.', claimState: 'claimed' });
    }
    const unclaim = async () => { if (claim) await releaseOffer({ offerId: claim.id, workspaceId }).catch(() => {}); };

    // Booking requests (api/_lib/bookingRequests.js): a service with
    // "Confirm bookings before they're final" holds the slot as a REQUEST
    // until the owner approves. Nothing is charged on a request.
    const request = requestFieldsFor({ service: svc, settingsRow, now });

    // Attach to an existing client by email; create a lead if missing.
    // When the form provided a phone, store / refresh it on the client
    // row so future bookings + reminders pick it up by default. Same
    // for SMS consent - never silently flip to TRUE; only stamp the
    // timestamp if the form explicitly opted in.
    let clientId = pkgRow ? pkgRow.client_id : null;
    // Capitals do not matter: a client the owner typed in as
    // Jane@Example.com is the same person booking as jane@example.com.
    const known = pkgRow ? null : await findClientByEmail(workspaceId, clientEmail);
    const existing = { rows: known ? [known] : [] };
    if (pkgRow) {
      // Signed-in package holder: their record already exists; never
      // create a lead or fire new-client flows.
    } else if (existing.rows.length > 0) {
      const ec = existing.rows[0];
      clientId = ec.id;
      // Anyone who knows a client's email can submit this form, so a
      // booking only ever FILLS blanks on the existing record: a phone,
      // address or consent the owner already holds is never replaced.
      // A phone number and text consent are filled ONLY for the client's
      // own signed-in account. Filled from a typed email, a stranger's
      // number became the client's number: the business's texts to that
      // client went to the stranger, and the stranger's replies arrived
      // as the client. Signed in, consent is stamped only when the record
      // has no phone yet or the submitted phone is the one on file -
      // consent given for some other number does not cover the stored one.
      // The submitted phone still rides on the booking row (client_phone).
      // Every SET expression reads the pre-update row, so `phone` below
      // is the stored value. A client who texted STOP (sms_stopped_at) is
      // never opted back in by this public form: only their own START
      // text or the client portal can do that.
      const newAddress = locationAddress || null;
      await sql`
        UPDATE clients SET
          last_seen_at   = NOW(),
          phone          = CASE WHEN ${signedIn}::boolean THEN COALESCE(phone, ${clientPhone}) ELSE phone END,
          sms_consent_at = CASE
            WHEN ${signedIn}::boolean AND ${smsConsent}::boolean AND sms_consent_at IS NULL AND sms_stopped_at IS NULL
                 AND (phone IS NULL OR phone = ${clientPhone}) THEN NOW()
            ELSE sms_consent_at END,
          address        = COALESCE(address, ${newAddress})
        WHERE id = ${clientId} AND workspace_id = ${workspaceId}
      `;
    } else {
      const newClient = await sql`
        INSERT INTO clients (workspace_id, name, email, phone, sms_consent_at, address, stage, source, last_seen_at)
        VALUES (${workspaceId}, ${clientName}, ${clientEmail},
                ${clientPhone}, ${smsConsent ? new Date().toISOString() : null},
                ${locationAddress},
                'lead', 'Booking', NOW())
        RETURNING *
      `;
      clientId = newClient.rows[0].id;
      // First-time booker - email a "claim your account" invite alongside
      // the booking confirmation that notifyNewBooking sends, when the
      // business invites new clients automatically (default on).
      keepAlive(inviteNewClientsEnabled(workspaceId)
        .then((on) => (on ? sendClientInvite({ workspaceId, clientId }) : null))
        .catch((e) => console.error('[booking] sendClientInvite failed:', e?.message)));
      // A first booking is how most leads enter the CRM - fire the
      // owner's client_created / lead_created workflows for them, same as
      // a manual add. Fire-and-forget like the other side effects below;
      // the helper never throws. Only on a fresh INSERT, so a returning
      // client (matched above) doesn't re-trigger.
      fireClientCreatedWorkflows({ workspaceId, client: newClient.rows[0], source: 'public-booking' });
    }

    // Meeting link for a virtual service: the owner's own link if they set
    // one, else a per-booking Jitsi room (unique so a leaked link can't be
    // reused for a future session with a different client).
    const videoRoomUrl = videoRoomUrlForService(svc);

    // Spend the package session first, with the same atomic guarded
    // decrement as every other path: two tabs racing for the last
    // session cannot both win. Given back if the booking doesn't stick.
    let pkgConsumed = null;
    const packageUseMode = pkgRow ? await packageUseModeFor(workspaceId) : null;
    if (pkgRow) {
      pkgConsumed = await consumeCredit({ workspaceId, clientPackageId, clientId: pkgRow.client_id, serviceId });
      if (!pkgConsumed.ok) {
        return refusalForFailedConsume(res, { workspaceId, clientPackageId, clientId: pkgRow.client_id, serviceId });
      }
    }
    const giveBack = async () => {
      await unclaim();
      if (!pkgConsumed?.ok) return;
      try { await restoreCredit({ workspaceId, clientPackageId }); }
      catch (e) { console.error('[public booking] restoreCredit failed:', e.message); }
    };

    // Booked from a shop page (body.shopSlug)? Only recorded when that shop
    // is published and this business is an active member of it; the
    // booking itself is this workspace's like any other.
    const viaShop = body.shopSlug ? await resolveShopReferral(String(body.shopSlug).slice(0, 60), workspaceId) : null;

    let insert;
    try {
      insert = await sql`
        INSERT INTO bookings (
          workspace_id, service_id, client_id, client_name, client_email, client_phone,
          date, start_min, end_min, notes, deposit_required, location_address,
          video_room_url, custom_field_values, add_on_ids, booking_total,
          gift_card_credit_cents, source, client_package_id, package_use_mode,
          requested_at, request_expires_at, shop_id, booked_via, booker_verified
        )
        VALUES (
          ${workspaceId}, ${serviceId}, ${clientId}, ${clientName}, ${clientEmail}, ${clientPhone},
          ${date}, ${start}, ${end}, ${notes}, ${depositRequired}, ${locationAddress},
          ${videoRoomUrl},
          ${JSON.stringify(cleanedCustomValues)}::jsonb,
          ${JSON.stringify(requestedAddOnIds)}::jsonb,
          ${bookingTotal},
          ${giftCardCreditCents},
          ${claim ? 'waitlist' : 'client'},
          ${pkgRow ? clientPackageId : null},
          ${packageUseMode},
          ${request ? request.requestedAt.toISOString() : null},
          ${request ? request.requestExpiresAt.toISOString() : null},
          ${viaShop ? viaShop.id : null},
          ${rebookToken && rebookToken.workspaceId === workspaceId ? 'rebook' : null},
          ${bookerVerified}
        )
        RETURNING *
      `;
    } catch (e) {
      await giveBack();
      throw e;
    }
    const newBookingRow = insert.rows[0];

    // Optimistic double-booking resolution (see losesBookingRace). The
    // public page is the hottest self-booking path, so two visitors can
    // pass the pre-insert hasConflict() for the same slot at once. Now
    // that our row is committed, yield if enough conflicting bookings
    // rank before us. Done BEFORE the gift-card debit so a loser doesn't
    // need to be refunded - just deleted.
    if (await losesBookingRace({
      workspaceId, dateISO: date, start, end, serviceId,
      capacity: serviceCapacity, travelBufferMin: travelBuffer, bufferMin: bufferMinutes,
      bookingId: newBookingRow.id, createdAt: newBookingRow.created_at,
    }).catch((e) => {
      console.error('[public booking] race recheck failed; keeping booking:', e.message);
      return false;
    })) {
      await sql`DELETE FROM bookings WHERE id = ${newBookingRow.id}`.catch(() => {});
      await giveBack();
      return badRequest(res, serviceCapacity > 1
        ? 'That class just filled up - please pick another time'
        : 'That slot was just taken - please pick another time');
    }
    if (pkgConsumed?.exhausted) {
      notifyPackageExhausted({ workspaceId, clientPackageId, clientId: pkgRow.client_id })
        .catch((e) => console.error('[booking] notifyPackageExhausted failed:', e?.message));
    }

    // Atomically debit the gift card after the booking row exists. If
    // the redemption fails (race against another concurrent redemption),
    // we MUST delete the booking row - leaving it half-committed creates
    // two bad outcomes:
    //   (a) deposit_required was already reduced by giftCardCreditCents
    //       at line ~ above, so the customer would pay a lower deposit
    //       for a booking they didn't actually fund with the card;
    //   (b) the slot stays held against a client who hasn't really
    //       paid, blocking other prospects from booking it.
    // Better: tear down the booking + release the slot + tell the
    // customer to try a different code.
    if (giftCardRow && giftCardCreditCents > 0) {
      try {
        await redeemAtomic({
          giftCardId: giftCardRow.id,
          workspaceId,
          amountCents: giftCardCreditCents,
          appliedToKind: 'booking',
          appliedToId: newBookingRow.id,
          clientId,
        });
      } catch {
        // Roll back the booking entirely. Best-effort - if the DELETE
        // also fails the row will be picked up by /api/cron/db-prune
        // eventually, but the slot stays held until then.
        await sql`DELETE FROM bookings WHERE id = ${newBookingRow.id}`.catch(() => {});
        await unclaim();
        return badRequest(res, 'Gift card was just used by another transaction - please try a different code.');
      }
    }
    const b = newBookingRow;
    // Evidence for disputes: the exact policy text, its version, the fees
    // in effect, time, IP and browser. Append-only.
    if (policyCheck.required) {
      await recordAcceptance({
        workspaceId, clientId, bookingId: b.id, policy: policyCheck.policy,
        status: policyStatus, source: 'booking_page', req, name: clientName, email: clientEmail,
        terms: policyTerms,
      });
    }

    // If a deposit is required AND the workspace has its chosen payment
    // provider connected (Stripe / Square / PayPal), mint a checkout
    // session for the deposit and return its URL so the public booker
    // can redirect the client to pay. Failures here don't block the
    // booking - the slot is held; owner can collect manually later.
    //
    // Was hardcoded to Stripe before, which silently no-op'd deposit
    // collection for Square/PayPal workspaces - clients were "confirmed"
    // without ever being asked to pay. Now routes through the provider
    // registry so all three work. The webhook handlers match the
    // returned sessionId back to the booking via bookings.deposit_
    // payment_intent (post-payment the webhook overwrites with the
    // real PI / payment id).
    let depositCheckoutUrl = null;
    if (depositRequired > 0 && !request) {
      try {
        const { adapter, name, settings } = await getProvider(workspaceId);
        // adapter.createCheckoutSession throws if the provider isn't
        // connected - swallow so the booking still completes. Owner can
        // collect the deposit manually after the fact.
        const base = appUrl();
        const depositCents = Math.round(depositRequired * 100);
        // Card on file for the cancellation policy: when this service has a
        // late-cancel or no-show fee and payments run through Stripe, the
        // deposit checkout also keeps the card (Stripe shows the client a
        // "saved for future payments" note) so a later fee can be charged.
        const keep = name === 'stripe'
          ? await cardOnFileCheckout({ workspaceId, clientId, service: svc, mode: 'customer', trusted: await buyerIsSignedInAs(req, clientEmail) }).catch(() => null)
          : null;
        const session = await adapter.createCheckoutSession({
          workspaceId,
          settings,
          ...(keep?.customerId ? { customerId: keep.customerId, saveCard: true } : keep?.newCustomer ? { newCustomer: true, saveCard: true } : {}),
          amountCents: depositCents,
          currency: (settings?.currency || 'usd').toUpperCase(),
          description: `Deposit · ${b.id.slice(0, 8)}`,
          // invoice_id sentinel `bookdep_<bookingId>` is recognized by
          // the webhook apply paths (stripe + square + paypal) to flip
          // bookings.deposit_paid instead of marking an invoice paid.
          metadata: { invoice_id: `bookdep_${b.id}`, booking_id: b.id, workspace_id: workspaceId, client_id: clientId },
          successUrl: `${base}/book/${encodeURIComponent(slug)}?deposit=paid`,
          cancelUrl:  `${base}/book/${encodeURIComponent(slug)}?deposit=cancelled`,
          customerEmail: clientEmail,
        });
        depositCheckoutUrl = session.url;
        await sql`
          UPDATE bookings SET deposit_payment_intent = ${session.sessionId}
          WHERE id = ${b.id}
        `;
      } catch (err) {
        console.warn(`[deposit] checkout session failed (provider connected?):`, err.message);
      }
    }
    // No deposit to pay but the service has a late-cancel or no-show fee:
    // offer the client a secure page to keep a card on file (Stripe setup
    // mode, nothing is charged). The confirmation screen shows the button;
    // older pages ignore the field.
    // A package session used when booked never carries a fee (the session
    // is the penalty), so there is nothing a card would be needed for.
    let cardSetupUrl = null;
    if (request && depositRequired > 0) {
      // Request with a deposit: save the card now (nothing charged), charge
      // it only when the owner approves (approveBookingRequest).
      cardSetupUrl = await depositCardSetupForRequest({
        workspaceId, clientId, bookingId: b.id, trusted: await buyerIsSignedInAs(req, clientEmail),
        successUrl: `${appUrl()}/book/${encodeURIComponent(slug)}?card=saved`,
        cancelUrl: `${appUrl()}/book/${encodeURIComponent(slug)}?card=skipped`,
      });
    } else if (!depositCheckoutUrl && !(pkgRow && packageUseMode !== 'completion')) {
      const setup = await cardOnFileCheckout({
        workspaceId, clientId, service: svc, mode: 'setup', trusted: await buyerIsSignedInAs(req, clientEmail),
        successUrl: `${appUrl()}/book/${encodeURIComponent(slug)}?card=saved`,
        cancelUrl: `${appUrl()}/book/${encodeURIComponent(slug)}?card=skipped`,
      }).catch(() => null);
      cardSetupUrl = setup?.url || null;
      // The page this booking's own card comes from: the only card a fee
      // may later go on when the booker was not signed in (bookingFees.js).
      if (setup?.sessionId) {
        await sql`UPDATE bookings SET card_setup_session = ${setup.sessionId} WHERE id = ${b.id} AND workspace_id = ${workspaceId}`.catch(() => {});
      }
    }
    // Side effects (thread + emails). Don't await - the public booker
    // should see "confirmed!" without waiting on Resend round-trips. Each is
    // .catch'd: an unhandled rejection here can crash the serverless function
    // (the response is already sent) and take down concurrent requests.
    if (claim) {
      await completeOffer({ offerId: claim.id, workspaceId, bookingId: b.id })
        .catch((e) => console.error('[booking] completeOffer failed:', e?.message));
    }
    if (request) {
      // Not a booking yet: the owner is asked; confirmation, Google sync and
      // intake forms run when they approve.
      notifyOwnerOfRequest({ workspaceId, bookingId: b.id });
      // ...and the client hears "We got your request" (1.0.6).
      notifyClientOfRequest({ workspaceId, bookingId: b.id });
    } else {
      notifyNewBooking({ workspaceId, bookingId: b.id, source: 'public' })
        .catch((e) => console.error('[booking] notifyNewBooking failed:', e?.message));
      syncOnBookingCreated({ workspaceId: b.workspace_id, bookingId: b.id })
        .catch((e) => console.error('[booking] syncOnBookingCreated failed:', e?.message));
      attachIntakeForms({ workspaceId, bookingId: b.id })
        .catch((e) => console.error('[booking] attachIntakeForms failed:', e?.message));
    }
    // One-tap add-to-calendar for the confirmation screen: a Google deep
    // link + a signed .ics URL (api/_lib/calendarLinks.js). Best-effort.
    let calendar = null;
    try {
      const inviteRow = await loadBookingForInvite({ bookingId: b.id, workspaceId });
      if (inviteRow) calendar = calendarLinksFor(inviteRow);
    } catch { /* confirmation still renders without the links */ }
    return created(res, {
      booking: {
        id: b.id,
        date: b.date instanceof Date ? b.date.toISOString().slice(0, 10) : b.date,
        startMin: b.start_min,
        endMin: b.end_min,
        videoRoomUrl: b.video_room_url || null,
        bookingTotal: Number(b.booking_total || 0),
        locationType,
        depositRequired,
        calendar: request ? null : calendar,
        clientPackageId: pkgRow ? clientPackageId : null,
        // 1.0.6: 'requested' until the owner approves, else 'confirmed'.
        status: request ? 'requested' : 'confirmed',
        isRequest: !!request,
        // The shop page this booking came through, when it did (1.0.6).
        viaShop: viaShop ? { slug: viaShop.slug, name: viaShop.name } : null,
      },
      // 1.0.6: present when the booking is a request awaiting approval.
      request: request ? { expiresAt: request.requestExpiresAt.toISOString(), holdHours: request.holdHours } : null,
      claimed: !!claim,
      depositCheckoutUrl,
      cardSetupUrl,
      policyAccepted: policyCheck.required ? policyStatus === 'accepted' : null,
      // Package bookings: the live count after this booking.
      ...(pkgRow ? {
        package: {
          id: clientPackageId,
          name: pkgRow.name,
          creditsRemaining: pkgConsumed.creditsRemaining,
          creditsTotal: Number(pkgRow.credits_total),
          state: pkgConsumed.creditsRemaining > 0 ? 'active' : 'used_up',
        },
      } : {}),
    });
  } catch (err) {
    return serverError(res, err);
  }
}
