// /api/clients
//   GET  → list current workspace's clients (optionally filtered by stage)
//   POST → create a new client / lead

import { sql } from '../_lib/db.js';
import { requireUser, validEmail } from '../_lib/auth.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { readBody } from '../_lib/body.js';
import { requireSameOrigin } from '../_lib/security.js';
import { serializeClientFor, serializeClientMinimal, helperSeesMinimalClients, VALID_STAGES } from '../_lib/clients.js';
import { helperClientScope } from '../_lib/helpers.js';
import { normalizePhone } from '../_lib/sms.js';
import { ownStorageUrl } from '../_lib/ownStorage.js';
import { clientDetailColumns, loadFieldDefs, mergeCustomFields, writeClientColumns } from '../_lib/clientDetails.js';
import { sendClientInvite, inviteNewClientsEnabled } from '../_lib/clientNotify.js';
import { celebrateFirstClient } from '../_lib/milestones.js';
import { fireClientCreatedWorkflows } from '../_lib/workflows.js';
import { badRequest, created, methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { encodeCursor, decodeCursor, cursorPageSize, looksLikeTimestamp, containsPattern } from '../_lib/listCursor.js';
import { clientAttention, nextBookings } from '../_lib/clientAttention.js';

// Tabs on the Clients screen. 'noemail' = no email on file (no reminders).
// 'attention': clients who need something from the owner (api/_lib/clientAttention.js).
const LIST_FILTERS = { all: null, active: 'active', leads: 'lead', paused: 'paused', noemail: 'noemail', attention: 'attention' };
const clampDays = (raw, dflt) => {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(3650, n) : dflt;
};

// One page of the Clients list (most recently seen first), and/or the
// numbers over the whole book (helpers: their visible clients only).
async function listClientsPage(req, res, { workspaceId, scopeIds, project }) {
  const filterKey = Object.prototype.hasOwnProperty.call(LIST_FILTERS, String(req.query.filter || 'all'))
    ? String(req.query.filter || 'all') : 'all';
  const filter = LIST_FILTERS[filterKey];
  const stageFilter = filter && filter !== 'noemail' && filter !== 'attention' ? filter : null;
  const noEmailOnly = filter === 'noemail';
  // Who needs something, over the whole book. Drives the row labels, the
  // "Needs attention" filter and its count, so the three always agree.
  // Owner only: the labels carry money owed and inbox state, which a
  // helper never sees whatever the owner has switched on for them.
  const ownerView = !req.helper;
  const attention = ownerView ? await clientAttention(workspaceId).catch(() => ({})) : {};
  const attentionIds = Object.keys(attention);
  const attentionOnly = filter === 'attention' ? attentionIds : null;
  const q = String(req.query.q || '').trim().slice(0, 200);
  const pattern = q ? containsPattern(q) : null;
  const out = {};

  if (req.query.summary !== undefined) {
    // The same rules the screen used to apply to its loaded list.
    const windowDays = clampDays(req.query.window, 30);
    const leadDays = clampDays(req.query.leadWindow, 30);
    const s = (await sql`
      SELECT
        COUNT(*)::int AS all_n,
        COUNT(*) FILTER (WHERE stage = 'active')::int AS active_n,
        COUNT(*) FILTER (WHERE stage = 'lead')::int AS leads_n,
        COUNT(*) FILTER (WHERE stage = 'paused')::int AS paused_n,
        COUNT(*) FILTER (WHERE COALESCE(btrim(email), '') = '')::int AS noemail_n,
        COUNT(*) FILTER (WHERE id = ANY(${attentionIds}::uuid[]))::int AS attention_n,
        COUNT(*) FILTER (WHERE stage = 'active' AND joined_at >= NOW() - make_interval(days => ${windowDays}))::int AS recent_actives,
        COUNT(*) FILTER (WHERE stage = 'lead' AND joined_at >= NOW() - make_interval(days => ${windowDays}))::int AS recent_leads,
        COUNT(*) FILTER (WHERE stage = 'paused' AND COALESCE(last_seen_at, joined_at) >= NOW() - make_interval(days => ${windowDays}))::int AS churn_n,
        COUNT(*) FILTER (WHERE stage = 'lead' AND joined_at >= NOW() - make_interval(days => ${leadDays}))::int AS leads_in_window
      FROM clients
      WHERE workspace_id = ${workspaceId}
        AND (${scopeIds}::uuid[] IS NULL OR id = ANY(${scopeIds}::uuid[]))
    `).rows[0];
    const conv = s.recent_actives + s.recent_leads;
    const churnBase = s.active_n + s.paused_n;
    out.summary = {
      counts: { all: s.all_n, active: s.active_n, leads: s.leads_n, paused: s.paused_n, noemail: s.noemail_n, ...(ownerView ? { attention: s.attention_n } : {}) },
      analytics: {
        windowDays, leadWindowDays: leadDays,
        recentActives: s.recent_actives, recentLeads: s.recent_leads,
        conversionRate: conv === 0 ? 0 : Math.round((s.recent_actives / conv) * 100),
        churnCount: s.churn_n,
        churnRate: churnBase === 0 ? 0 : Math.round((s.churn_n / churnBase) * 100),
        leadsInWindow: s.leads_in_window,
      },
    };
    if (req.query.summary === 'only') return ok(res, out);
  }

  const limit = cursorPageSize(req.query.limit);
  let after = [null, null];
  if (req.query.cursor) {
    const c = decodeCursor(String(req.query.cursor), 2);
    if (!c || !looksLikeTimestamp(c[0])) return badRequest(res, 'That page link is out of date. Reload the list.');
    after = c;
  }
  // Search matches the name, the email or any tag ("contains", any case).
  const r = await sql`
    SELECT *, COALESCE(last_seen_at, joined_at)::text AS cursor_seen
      FROM clients
     WHERE workspace_id = ${workspaceId}
       AND (${scopeIds}::uuid[] IS NULL OR id = ANY(${scopeIds}::uuid[]))
       AND (${stageFilter}::text IS NULL OR stage = ${stageFilter})
       AND (${noEmailOnly} = FALSE OR COALESCE(btrim(email), '') = '')
       AND (${attentionOnly}::uuid[] IS NULL OR id = ANY(${attentionOnly}::uuid[]))
       AND (${pattern}::text IS NULL OR name ILIKE ${pattern} OR email ILIKE ${pattern}
            OR EXISTS (SELECT 1 FROM unnest(tags) t WHERE t ILIKE ${pattern}))
       AND (${after[0]}::timestamptz IS NULL
            OR (COALESCE(last_seen_at, joined_at), id) < (${after[0]}::timestamptz, ${after[1]}::uuid))
     ORDER BY COALESCE(last_seen_at, joined_at) DESC, id DESC
     LIMIT ${limit + 1}
  `;
  const hasMore = r.rows.length > limit;
  const page = hasMore ? r.rows.slice(0, limit) : r.rows;
  const last = page[page.length - 1];
  // Each row says why the client needs the owner, or when they are next in.
  // (A helper may only see bookings assigned to them, so they get neither.)
  const upcoming = ownerView ? await nextBookings(workspaceId, page.map((c) => c.id)).catch(() => ({})) : {};
  out.clients = page.map((row) => (ownerView
    ? { ...project(row), attention: attention[row.id] || null, nextBooking: upcoming[row.id] || null }
    : project(row)));
  out.hasMore = hasMore;
  out.nextOffset = null;
  out.nextCursor = hasMore ? encodeCursor([last.cursor_seen, last.id]) : null;
  // How many match this tab + search in all (first page only).
  if (!req.query.cursor) {
    const t = await sql`
      SELECT COUNT(*)::int AS n FROM clients
       WHERE workspace_id = ${workspaceId}
         AND (${scopeIds}::uuid[] IS NULL OR id = ANY(${scopeIds}::uuid[]))
         AND (${stageFilter}::text IS NULL OR stage = ${stageFilter})
         AND (${noEmailOnly} = FALSE OR COALESCE(btrim(email), '') = '')
         AND (${attentionOnly}::uuid[] IS NULL OR id = ANY(${attentionOnly}::uuid[]))
         AND (${pattern}::text IS NULL OR name ILIKE ${pattern} OR email ILIKE ${pattern}
              OR EXISTS (SELECT 1 FROM unnest(tags) t WHERE t ILIKE ${pattern}))`;
    out.total = t.rows[0].n;
  }
  return ok(res, out);
}

export default async function handler(req, res) {
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    // Helpers: the clients permission for the list + adding; the schedule
    // permission may also READ (a booking needs a client to attach to).
    const workspaceId = await ensureActiveWorkspace(user, req, res, {
      helper: req.method === 'GET' ? ['clients', 'schedule'] : 'clients',
    });
    if (!workspaceId) return;
    if (req.method === 'GET') {
      // Tolerate partial schema: a missing `clients` table or column
      // returns an empty list instead of 500ing the whole Clients tab.
      // Email lookup is a whole-address match - used by AddBookingModal to
      // find the matching client without making the owner pick from a list.
      // Capitals do not matter, and the record chosen is the one every
      // checkout and booking would choose (see findClientByEmail).
      try {
        // Helper mode without the clients permission (i.e. schedule
        // only): a minimal projection (id, name, email, phone) and, when
        // they lack schedule too, only the clients they are booked with.
        // helperClientScope returns null for "no restriction".
        const minimal = helperSeesMinimalClients(req);
        const scope = minimal ? await helperClientScope(req.helper) : null;
        const scopeIds = scope === null ? null : scope; // [] = sees nobody
        const project = minimal ? serializeClientMinimal : serializeClientFor(req);
        const email = (req.query.email || '').toString().trim().toLowerCase();
        if (email) {
          const r = scopeIds
            ? await sql`
                SELECT * FROM clients
                WHERE workspace_id = ${workspaceId} AND LOWER(email) = ${email}
                  AND id = ANY(${scopeIds}::uuid[])
                ORDER BY (email = ${email}) DESC, created_at ASC, id ASC
                LIMIT 1
              `
            : await sql`
                SELECT * FROM clients
                WHERE workspace_id = ${workspaceId} AND LOWER(email) = ${email}
                ORDER BY (email = ${email}) DESC, created_at ASC, id ASC
                LIMIT 1
              `;
          return ok(res, { clients: r.rows.map(project) });
        }

        // Screen paging (the web Clients list): ?cursor= (empty for the
        // first page), with optional ?filter= and ?q=, and ?summary=1 for
        // the tab counts and the analytics cards computed over the WHOLE
        // book (never the loaded page). Without ?cursor / ?summary the
        // list below is unchanged (iPhone 1.0.5 and the pickers use it).
        if (req.query.cursor !== undefined || req.query.summary !== undefined) {
          return listClientsPage(req, res, { workspaceId, scopeIds, project });
        }

        // Bounded pagination guardrail: previously this endpoint
        // returned every client in the workspace (no LIMIT). A long-
        // tenured owner with 1K+ clients downloaded multi-MB JSON on
        // every Clients-tab visit. Now: default cap of 1000, hard
        // ceiling of 5000, plus a `hasMore` flag so a future UI can
        // wire pagination without a contract break. Existing callers
        // (current Clients.jsx, AddBookingModal etc) keep working
        // unchanged - they just see "your first 1000 clients" which
        // is fine for every workspace until the UI catches up.
        const requestedLimit = Number.parseInt(req.query.limit, 10);
        const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.min(req.helper ? 1000 : 5000, requestedLimit)
          : 1000;
        const requestedOffset = Number.parseInt(req.query.offset, 10);
        const offset = Number.isFinite(requestedOffset) && requestedOffset > 0
          ? requestedOffset
          : 0;
        // Fetch limit+1 so we can tell the caller whether there's
        // more without a second COUNT query.
        const probeLimit = limit + 1;

        const { stage } = req.query;
        const stageFilter = stage && VALID_STAGES.has(stage) ? stage : null;
        // One query; the optional filters collapse to TRUE when unset.
        const r = await sql`
          SELECT * FROM clients
          WHERE workspace_id = ${workspaceId}
            AND (${stageFilter}::text IS NULL OR stage = ${stageFilter})
            AND (${scopeIds}::uuid[] IS NULL OR id = ANY(${scopeIds}::uuid[]))
          ORDER BY COALESCE(last_seen_at, joined_at) DESC
          LIMIT ${probeLimit} OFFSET ${offset}
        `;
        const rows = r.rows;
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        return ok(res, {
          clients: page.map(project),
          hasMore,
          nextOffset: hasMore ? offset + limit : null,
        });
      } catch (e) {
        console.error('[clients GET] query failed (returning empty list):', e.message);
        return ok(res, { clients: [], hasMore: false, nextOffset: null });
      }
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      const name = (body.name || '').toString().trim();
      const email = body.email ? body.email.toString().trim().toLowerCase() : null;
      if (email && (email.length > 254 || !validEmail(email))) return badRequest(res, "That email doesn't look right");
      const source = body.source ? body.source.toString().slice(0, 60) : null;
      const stage = VALID_STAGES.has(body.stage) ? body.stage : 'lead';
      const address = body.address ? body.address.toString().trim().slice(0, 500) : null;
      const photoUrl = body.photoUrl ? body.photoUrl.toString().slice(0, 1000) : null;
      // Only a file in the app's own upload storage (api/_lib/ownStorage.js).
      if (photoUrl && !ownStorageUrl(photoUrl)) return badRequest(res, 'That photo could not be used. Please upload it again.');

      if (!name) return badRequest(res, 'Name is required');
      if (name.length > 120) return badRequest(res, 'Name too long');

      // Either contact channel works. Solo service businesses have
      // phone-only and walk-in clients every day - forcing an email
      // meant they literally couldn't be recorded (or got fake
      // addresses that bounced invites). Everything email-dependent
      // (portal invite, confirmations, invoices) already degrades
      // gracefully when email is null.
      let phone = null;
      if (body.phone != null && String(body.phone).trim()) {
        phone = normalizePhone(body.phone);
        if (!phone) return badRequest(res, 'Phone number is not a valid format');
      }
      if (!email && !phone) {
        return badRequest(res, 'Add an email or a phone number so you can reach them');
      }
      const smsConsentAt = body.smsConsent && phone ? new Date().toISOString() : null;

      // "More details" from the add form (all optional; older app builds
      // send none of them).
      const details = clientDetailColumns(body);
      if (details.errors.length) return badRequest(res, details.errors[0]);
      const extra = { ...details.cols };
      if (body.notes != null && String(body.notes).trim()) extra.notes = String(body.notes).slice(0, 4000);
      if ('customFields' in body) {
        const merged = mergeCustomFields({}, body.customFields, await loadFieldDefs(workspaceId));
        if (merged.errors.length) return badRequest(res, merged.errors[0]);
        if (Object.keys(merged.values).length) extra.custom_fields = merged.values;
      }

      // One person, one record. A second add with the same email (or the
      // same phone when there is no email) points the owner at the
      // existing client instead of creating a lookalike that splits
      // their history across two rows.
      const dupe = await sql`
        SELECT id, name FROM clients
        WHERE workspace_id = ${workspaceId}
          AND (
            (${email}::text IS NOT NULL AND lower(email) = ${email})
            OR (${email}::text IS NULL AND ${phone}::text IS NOT NULL AND phone = ${phone})
          )
        LIMIT 1`;
      if (dupe.rows.length) {
        const d = dupe.rows[0];
        res.setHeader('Content-Type', 'application/json');
        return res.status(409).json({
          error: `${d.name} is already in your clients with that ${email ? 'email' : 'phone number'}. Open their record instead of adding them again.`,
          existingId: d.id,
        });
      }

      const tags = source ? [source] : [];
      const { rows } = await sql`
        INSERT INTO clients (
          workspace_id, name, email, phone, sms_consent_at, stage,
          tags, source, address, photo_url
        )
        VALUES (
          ${workspaceId}, ${name}, ${email}, ${phone}, ${smsConsentAt}, ${stage},
          ${tags}, ${source}, ${address}, ${photoUrl}
        )
        RETURNING *
      `;
      if (Object.keys(extra).length) {
        const withDetails = await writeClientColumns(rows[0].id, workspaceId, extra);
        if (withDetails) rows[0] = withDetails;
      }
      // Portal invite. The add form sends the owner's explicit choice
      // (sendInvite true/false; its checkbox starts from the business
      // setting). A caller that says nothing follows the business setting
      // "Invite new clients automatically" (default on). Awaited so the
      // response can say whether it really went out (opt-outs, daily cap
      // and send failures report sent:false and leave no "invited" stamp).
      let invite = { sent: false, reason: rows[0]?.email ? 'off' : 'no-email' };
      if (rows[0]?.email) {
        const wantInvite = typeof body.sendInvite === 'boolean'
          ? body.sendInvite
          : await inviteNewClientsEnabled(workspaceId);
        if (wantInvite) {
          invite = await sendClientInvite({ workspaceId, clientId: rows[0].id });
          if (invite.sent) {
            const fresh = await sql`SELECT invite_sent_at FROM clients WHERE id = ${rows[0].id} AND workspace_id = ${workspaceId}`;
            rows[0].invite_sent_at = fresh.rows[0]?.invite_sent_at || rows[0].invite_sent_at;
          }
        }
      }
      // First-client milestone (best-effort, one-time, ignores demo data).
      celebrateFirstClient(workspaceId).catch(() => {});
      // Fire workflows: client_created always; lead_created when stage='lead'.
      // Awaited so action results land before we respond - keeps the
      // "Just-now triggered" run visible in the workflow runs list when
      // the owner refreshes.
      await fireClientCreatedWorkflows({ workspaceId, client: rows[0], source: 'manual-create' });
      return created(res, {
        client: serializeClientFor(req)(rows[0]),
        invite: { sent: !!invite.sent, reason: invite.sent ? null : (invite.reason || null) },
      });
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    return serverError(res, err);
  }
}
