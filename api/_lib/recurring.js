// Helpers for recurring invoices: serialization, cadence math, and
// the materialization that the daily cron uses to mint new invoice
// rows.
import { sql } from './db.js';
import { computeTotals, cleanItems, nextInvoiceNumber } from './finance.js';

export const VALID_CADENCE = new Set(['weekly', 'biweekly', 'monthly', 'quarterly', 'yearly']);
export const VALID_STATUS  = new Set(['active', 'paused', 'ended']);

export function serializeRecurring(row) {
  if (!row) return null;
  const items = row.items || [];
  const taxRate  = Number(row.tax_rate || 0);
  const discount = Number(row.discount || 0);
  const totals = computeTotals(items, taxRate, discount);
  return {
    id:            row.id,
    name:          row.name,
    clientId:      row.client_id,
    clientName:    row.client_name,
    clientEmail:   row.client_email,
    items,
    taxRate,
    discount,
    notes:         row.notes,
    cadence:       row.cadence,
    nextRunAt:     toDateString(row.next_run_at),
    endDate:       toDateString(row.end_date),
    status:        row.status,
    autoSend:      !!row.auto_send,
    lastRunAt:     row.last_run_at,
    lastInvoiceId: row.last_invoice_id,
    occurrencesRun: row.occurrences_run,
    subtotal:      totals.subtotal,
    tax:           totals.tax,
    total:         totals.total,
    createdAt:     row.created_at,
    updatedAt:     row.updated_at,
  };
}

function toDateString(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'string') return v.slice(0, 10);
  return null;
}

// Advance a YYYY-MM-DD string by one cadence interval. Pure function
// - operates in UTC to dodge DST surprises around month boundaries.
export function advanceDate(dateStr, cadence) {
  const d = new Date(dateStr + 'T00:00:00Z');
  // Month math must clamp, not overflow: setUTCMonth(+1) on Jan 31
  // lands on "Feb 31" → Mar 3, silently skipping February's invoice
  // and drifting the bill day forever. Clamp to the target month's
  // last day instead. Note the day compounds through short months
  // (Jan 31 → Feb 28 → Mar 28) - deliberate: stable, never skips a
  // month, never drifts past the original day.
  const addMonthsClamped = (months) => {
    const day = d.getUTCDate();
    const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
    const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(day, lastDay));
    d.setTime(target.getTime());
  };
  switch (cadence) {
    case 'weekly':    d.setUTCDate(d.getUTCDate() + 7); break;
    case 'biweekly':  d.setUTCDate(d.getUTCDate() + 14); break;
    case 'monthly':   addMonthsClamped(1); break;
    case 'quarterly': addMonthsClamped(3); break;
    case 'yearly':    d.setUTCFullYear(d.getUTCFullYear() + 1); break;
    default: break;
  }
  return d.toISOString().slice(0, 10);
}

// Caller-side validator for incoming POST/PATCH bodies. Returns
// { ok: true, sanitized } or { ok: false, error }.
export function cleanRecurringInput(body, { partial = false } = {}) {
  const out = {};

  if ('name' in body || !partial) {
    const v = (body.name || '').toString().trim();
    if (!v && !partial) return { ok: false, error: 'name is required' };
    if (v) {
      if (v.length > 200) return { ok: false, error: 'name too long' };
      out.name = v;
    }
  }
  if ('clientId' in body) {
    out.clientId = body.clientId ? String(body.clientId) : null;
  }
  if ('items' in body || !partial) {
    const items = cleanItems(body.items ?? []);
    if (items === null) return { ok: false, error: 'invalid items' };
    out.items = items;
  }
  if ('taxRate' in body) {
    const n = Number(body.taxRate);
    if (!Number.isFinite(n) || n < 0 || n > 100) return { ok: false, error: 'taxRate must be 0 to 100' };
    out.taxRate = n;
  }
  if ('discount' in body) {
    const n = Number(body.discount);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'discount must be non-negative' };
    out.discount = n;
  }
  if ('notes' in body) {
    out.notes = body.notes ? String(body.notes).slice(0, 4000) : null;
  }
  if ('cadence' in body || !partial) {
    const c = (body.cadence || '').toString();
    if (!VALID_CADENCE.has(c) && !partial) return { ok: false, error: 'cadence is required' };
    if (VALID_CADENCE.has(c)) out.cadence = c;
  }
  if ('nextRunAt' in body || 'startDate' in body || !partial) {
    const v = (body.nextRunAt || body.startDate || '').toString();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return { ok: false, error: 'nextRunAt must be YYYY-MM-DD' };
    if (v) out.nextRunAt = v;
    else if (!partial) return { ok: false, error: 'startDate is required' };
  }
  if ('endDate' in body) {
    const v = (body.endDate || '').toString();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return { ok: false, error: 'endDate must be YYYY-MM-DD' };
    out.endDate = v || null;
  }
  if ('status' in body) {
    const s = (body.status || '').toString();
    if (!VALID_STATUS.has(s)) return { ok: false, error: 'invalid status' };
    out.status = s;
  }
  if ('autoSend' in body) {
    out.autoSend = !!body.autoSend;
  }
  return { ok: true, sanitized: out };
}

// After an owner restores a deleted account: move each of their active
// schedules on to its next date from today. While the account was deleted
// nothing ran (api/cron/recurring-invoices.js skips a deleted owner), so
// next_run_at is in the past. Left there, the daily job would mint one
// invoice per missed period, back to back, and charge clients' cards for
// all of them the morning after the restore. Missed periods are skipped,
// not billed. A schedule due today is left due today.
// Returns how many schedules were moved.
export async function skipMissedRecurringPeriods(ownerUserId) {
  if (!ownerUserId) return 0;
  const { rows } = await sql`
    SELECT ri.id, ri.next_run_at, ri.cadence, ri.end_date,
           (NOW() AT TIME ZONE COALESCE(cs.timezone, 'UTC'))::date::text AS today
      FROM recurring_invoices ri
      JOIN workspaces w ON w.id = ri.workspace_id
      LEFT JOIN calendar_settings cs ON cs.workspace_id = ri.workspace_id
     WHERE w.owner_id = ${ownerUserId}
       AND ri.status = 'active'
       AND ri.next_run_at < (NOW() AT TIME ZONE COALESCE(cs.timezone, 'UTC'))::date
  `;
  let moved = 0;
  for (const r of rows) {
    const old = toDateString(r.next_run_at);
    let next = old;
    for (let i = 0; i < 2000 && next < r.today; i++) next = advanceDate(next, r.cadence);
    if (next === old) continue;
    const ended = !!(r.end_date && toDateString(r.end_date) < next);
    // eslint-disable-next-line no-await-in-loop
    const upd = await sql`
      UPDATE recurring_invoices SET
        next_run_at = ${next}::date,
        status      = ${ended ? 'ended' : 'active'},
        updated_at  = NOW()
      WHERE id = ${r.id} AND status = 'active' AND next_run_at = ${old}::date
      RETURNING id
    `;
    moved += upd.rows.length;
  }
  return moved;
}

// Materializes a single recurring schedule into a real invoice row.
// Caller is the cron (or a manual "Run now" button). Returns the
// new invoice row, or null if the schedule is no longer eligible
// (already past end_date, paused, etc.).
//
// On success, advances the schedule's next_run_at, stamps last_run_at
// and last_invoice_id, and bumps occurrences_run. The caller decides
// whether to also auto-send (see flags on the schedule row).
export async function materializeOne(scheduleId) {
  const r = await sql`SELECT * FROM recurring_invoices WHERE id = ${scheduleId}`;
  const s = r.rows[0];
  if (!s) return { skipped: true, reason: 'not-found' };
  if (s.status !== 'active') return { skipped: true, reason: 'not-active' };
  const today = new Date().toISOString().slice(0, 10);
  if (toDateString(s.next_run_at) > today) return { skipped: true, reason: 'not-due' };
  if (s.end_date && toDateString(s.end_date) < toDateString(s.next_run_at)) {
    await sql`UPDATE recurring_invoices SET status = 'ended', updated_at = NOW() WHERE id = ${scheduleId}`;
    return { skipped: true, reason: 'past-end' };
  }

  // Race-safe claim: advance next_run_at FIRST via a conditional UPDATE
  // gated on the old value. If two cron invocations overlap (Vercel
  // cold-start retry), only one matches the WHERE - the loser gets
  // zero rows back and bails without writing an invoice. Without this,
  // both invocations passed the not-due check above and double-billed.
  //
  // Ordering note: schedule advances BEFORE invoice insert. If the
  // INSERT below were to crash, the schedule is already advanced and
  // we don't retry until the next cycle. That's the right trade - a
  // missed billing is recoverable by the owner; a double billing is
  // a refund + a credibility hit.
  const oldNext = toDateString(s.next_run_at);
  const newNext = advanceDate(oldNext, s.cadence);
  const overEnd = s.end_date && toDateString(s.end_date) < newNext;
  const claim = await sql`
    UPDATE recurring_invoices SET
      next_run_at      = ${newNext}::date,
      last_run_at      = NOW(),
      occurrences_run  = occurrences_run + 1,
      status           = ${overEnd ? 'ended' : s.status},
      updated_at       = NOW()
    WHERE id = ${scheduleId}
      AND next_run_at = ${oldNext}::date
      AND status = 'active'
    RETURNING id
  `;
  if (claim.rows.length === 0) {
    // Lost the race to a concurrent cron invocation. Don't write
    // an invoice - the winner already did (or already advanced
    // past this tick).
    return { skipped: true, reason: 'claim-lost' };
  }

  const num = await nextInvoiceNumber(s.workspace_id);
  const number = `INV-${num}`;

  const issueDate = oldNext;
  // Default due in 14 days from issue (matches the casual default
  // most service providers expect).
  const dueDate = addDays(issueDate, 14);

  const ins = await sql`
    INSERT INTO invoices (
      workspace_id, number, client_id, client_name, client_email,
      issue_date, due_date, items, tax_rate, discount, notes, currency,
      status, activity, recurring_invoice_id
    ) VALUES (
      ${s.workspace_id}, ${number}, ${s.client_id}, ${s.client_name}, ${s.client_email},
      ${issueDate}, ${dueDate}, ${JSON.stringify(s.items || [])}::jsonb,
      ${s.tax_rate}, ${s.discount}, ${s.notes},
      COALESCE(${s.currency ?? null}, (SELECT currency FROM finance_settings WHERE workspace_id = ${s.workspace_id}), 'USD'),
      'draft',
      ${JSON.stringify([{ ts: new Date().toISOString(), kind: 'auto-created', text: `Auto-created from recurring: ${s.name}` }])}::jsonb,
      ${s.id}
    )
    RETURNING *
  `;
  const newInvoice = ins.rows[0];

  // Stamp last_invoice_id now that we own the row (race already
  // resolved above; this is unconditional).
  await sql`
    UPDATE recurring_invoices SET
      last_invoice_id = ${newInvoice.id},
      updated_at      = NOW()
    WHERE id = ${scheduleId}
  `;

  return { skipped: false, schedule: s, invoice: newInvoice };
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
