// The client record a public checkout makes before any money has arrived.
//
// The four public checkouts (packages, memberships, programs, the shop)
// need a client id to put in the checkout, so that the payment, when it
// lands, is tied to the right person. For a buyer the business has never
// seen, that means a new client record made from a name and an email that
// anyone can type, with no payment behind it. Left as it was, a script
// could fill a business's client list with made-up leads.
//
// What keeps that harmless:
//   - the same email always reuses the same record (findClientByEmail);
//   - one network address may start only a few NEW records an hour and a
//     day, and fewer still at a business that already has many unpaid ones;
//   - the record is stamped clients.checkout_pending_at. The stamp comes
//     off when the checkout is completed (checkoutCompleted, called by both
//     payment webhooks). The "lead waiting on a reply" prompts skip stamped
//     records, and nothing is sent or announced for one;
//   - a record still stamped after KEEP_DAYS, that nothing in the database
//     points at and nobody has edited, is removed by the nightly sweep
//     (api/cron/db-prune.js). A checkout page cannot be paid after a day,
//     so nothing can arrive for it any more.
import { sql } from './db.js';
import { findClientByEmail } from './clientResolve.js';
import { rateLimit, getClientIp, networkOfIp } from './rate-limit.js';

export const CHECKOUT_CLIENT_LIMITS = {
  perNetHour: 5, perNetDay: 12,
  // Unpaid records one business has from the last day before each network
  // is held to perNetDayWhenBusy new ones a day there.
  busyAt: 25, perNetDayWhenBusy: 1,
  // Longer than a checkout page can be paid (a day) plus the days a payment
  // provider keeps retrying a notice that did not get through (three).
  keepDays: 5,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Find the buyer's client record, or make one (stamped as unpaid).
//   { clientId, existing }   existing = the row found by email, or null
//   { limited: true, retryAfterSeconds }   this address has started too
//     many new records. The caller decides: refuse (tooManyCheckouts), or
//     carry on without a client record where one is not needed.
export async function checkoutClient({ req, workspaceId, name, email, source, stage = 'lead' }) {
  const existing = await findClientByEmail(workspaceId, email);
  if (existing) {
    // Still unpaid from an earlier try: the days start again, so the sweep
    // cannot remove the record while this new checkout is open. If someone
    // has edited the record since, it is theirs now and is never swept.
    await sql`
      UPDATE clients
         SET checkout_pending_at = CASE WHEN updated_at > checkout_pending_at THEN NULL ELSE NOW() END
       WHERE id = ${existing.id} AND workspace_id = ${workspaceId} AND checkout_pending_at IS NOT NULL
    `;
    return { clientId: existing.id, existing };
  }
  const L = CHECKOUT_CLIENT_LIMITS;
  const net = networkOfIp(getClientIp(req));
  const limits = [
    { key: `coclient:${net}`, max: L.perNetHour, windowSeconds: 3600 },
    { key: `coclient-day:${net}`, max: L.perNetDay, windowSeconds: 86400 },
  ];
  const unpaid = await sql`
    SELECT COUNT(*)::int AS n FROM clients
     WHERE workspace_id = ${workspaceId} AND checkout_pending_at > NOW() - INTERVAL '1 day'
  `;
  if (unpaid.rows[0].n >= L.busyAt) {
    limits.push({ key: `coclient-busy:${net}|${workspaceId}`, max: L.perNetDayWhenBusy, windowSeconds: 86400 });
  }
  for (const limit of limits) {
    const r = await rateLimit(limit);
    if (!r.allowed) return { limited: true, retryAfterSeconds: r.retryAfterSeconds };
  }
  const ins = await sql`
    INSERT INTO clients (workspace_id, name, email, stage, source, checkout_pending_at)
    VALUES (${workspaceId}, ${name}, ${email}, ${stage}, ${source}, NOW())
    RETURNING id
  `;
  return { clientId: ins.rows[0].id, existing: null };
}

// The 429 for a checkout that needs a client record and may not make one.
export function tooManyCheckouts(res, retryAfterSeconds = 3600) {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  return res.status(429).json({
    error: 'Too many checkouts were started from this connection. Please wait a while and try again.',
    retryAfterSeconds,
  });
}

// A checkout was completed (paid, or paying by a method that takes days):
// the buyer is real, the record stays. Called for every completed checkout
// session; one that has nothing to do with an unpaid record changes
// nothing. Never throws.
export async function checkoutCompleted({ workspaceId, session }) {
  try {
    const md = session?.metadata || {};
    if (UUID_RE.test(String(md.client_id || ''))) {
      await sql`
        UPDATE clients SET checkout_pending_at = NULL
         WHERE id = ${md.client_id} AND workspace_id = ${workspaceId} AND checkout_pending_at IS NOT NULL
      `;
    } else if (UUID_RE.test(String(md.order_id || ''))) {
      // A shop order carries the order, and the order carries the client.
      await sql`
        UPDATE clients c SET checkout_pending_at = NULL
          FROM orders o
         WHERE o.id = ${md.order_id} AND o.workspace_id = ${workspaceId}
           AND c.id = o.client_id AND c.workspace_id = ${workspaceId} AND c.checkout_pending_at IS NOT NULL
      `;
    }
  } catch (err) {
    console.warn('[checkout clients] could not clear the unpaid stamp:', err.message);
  }
}

// What an abandoned checkout itself leaves behind, which must not count as
// "something is attached to this client": the unpaid shop order, and a
// place in a program that is no longer held.
const LEFTOVERS = {
  'orders.client_id': `ref.status <> 'pending'`,
  'program_checkout_holds.client_id': `ref.expires_at > NOW()`,
};

// The WHERE clause (on `clients`) for the nightly sweep: stamped longer
// than `days` ago, never edited since, no card, no revenue, and not one
// row in ANY table pointing at it. The tables are read from the database
// itself (every foreign key to clients, plus the few plain uuid columns
// that hold a client id), so a table added later is covered without
// anyone remembering this list.
export async function unpaidCheckoutClientsWhere(days = CHECKOUT_CLIENT_LIMITS.keepDays) {
  const { rows } = await sql`
    SELECT cl.relname AS tbl, a.attname AS col
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = current_schema()
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = 'clients'::regclass AND array_length(c.conkey, 1) = 1
    UNION
    SELECT col.table_name, col.column_name
      FROM information_schema.columns col
      JOIN information_schema.tables t
        ON t.table_schema = col.table_schema AND t.table_name = col.table_name AND t.table_type = 'BASE TABLE'
     WHERE col.table_schema = current_schema() AND col.data_type = 'uuid'
       AND col.column_name LIKE '%client_id' AND col.table_name <> 'clients'
  `;
  const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const attached = rows.map(({ tbl, col }) => {
    const extra = LEFTOVERS[`${tbl}.${col}`];
    return `NOT EXISTS (SELECT 1 FROM ${ident(tbl)} AS ref WHERE ref.${ident(col)} = clients.id${extra ? ` AND ${extra}` : ''})`;
  });
  return [
    `checkout_pending_at IS NOT NULL`,
    // Never under two days: a checkout page can be paid for one.
    `checkout_pending_at < NOW() - INTERVAL '${Math.max(2, Math.floor(Number(days) || 0))} days'`,
    `updated_at <= checkout_pending_at`,
    `payment_method_id IS NULL`,
    // Someone opened a client account on this record: it is theirs.
    `user_id IS NULL`,
    `COALESCE(lifetime_value, 0) = 0`,
    ...attached,
  ].join('\n         AND ');
}
