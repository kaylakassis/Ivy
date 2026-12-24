// /api/cron/recurring-invoices - daily at 08:00 UTC.
//
// Walks every recurring schedule whose next_run_at is on or before
// today and that's still 'active', mints a fresh invoice from the
// template, advances the schedule, and (if auto_send is on) emails
// the recipient + posts a thread message exactly like the manual
// /api/invoices/send path.
//
// Auth mirrors the other crons: cron-secret OR admin-secret OR a
// signed-in super-admin clicking the in-app trigger.
//
// Per-run cap of 200 to avoid runaway materialization on a misconfigured
// schedule. The cron is idempotent across runs because each successful
// materialization advances next_run_at past today.
import { sql } from '../_lib/db.js';
import { reportError } from '../_lib/monitoring.js';
import { cronAuthorized } from '../_lib/cronAuth.js';
import { materializeOne } from '../_lib/recurring.js';
import { chargeInvoiceAutopay, runAutopaySweep } from '../_lib/autopay.js';
import { computeTotals } from '../_lib/finance.js';
import { generateRawToken, appUrl } from '../_lib/tokens.js';
import { sendEmailToClient, emailShell } from '../_lib/email.js';
import { notifyOwnerSafe, notifyClientSafe } from '../_lib/push.js';
import { fetchBranding, makeBrandingCache } from '../_lib/branding.js';
import { ok, serverError, unauthorized } from '../_lib/json.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import crypto from 'node:crypto';
import { trackCron } from '../_lib/cronMetrics.js';
import { shardFromReq, shardClause, withDeadline, terminationReason } from '../_lib/cronShard.js';

// Per-batch fetch. Each row is one materializeOne() + an optional email
// send via Resend (throttled to ~8/sec). 200 keeps the deadline check
// timely without thrashing the candidate query.
const BATCH_SIZE = 200;

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtMoney(n) { return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

async function handler(req, res) {
  if (!(await cronAuthorized(req))) return unauthorized(res);

  try {
    await ensureSchemaApplied();

    const { shard, shards } = shardFromReq(req);
    const shardFilter = shardClause({ shard, shards }, 'ri.workspace_id');

    let considered = 0, materialized = 0, sent = 0, errors = 0, batches = 0, charged = 0, chargeFailed = 0;
    let autopaySweep = null;
    let emptied = false;
    const getBranding = makeBrandingCache();

    // Deadline-driven loop: process batches until the candidate set
    // drains or we approach the function timeout. materializeOne()
    // advances next_run_at past today on success, so re-running the
    // candidate query naturally yields fresh rows each batch.
    await withDeadline(async (deadline) => {
      while (Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        const due = await sql.query(
          // A business whose owner has deleted their account produces
          // nothing: no invoice is minted, no card charged, no receipt sent
          // (the account can still be restored for 30 days, and this job
          // used to keep billing its clients all that time). The joins are
          // inner on purpose: no owner, a deleted owner, or data already
          // purged all mean "not running".
          `SELECT ri.id FROM recurring_invoices ri
            JOIN workspaces w ON w.id = ri.workspace_id AND w.data_purged_at IS NULL
            JOIN users u ON u.id = w.owner_id AND u.deleted_at IS NULL
            LEFT JOIN calendar_settings cs ON cs.workspace_id = ri.workspace_id
            WHERE ri.status = 'active'
              AND ri.next_run_at <= (NOW() AT TIME ZONE COALESCE(cs.timezone, 'UTC'))::date
              ${shardFilter}
            ORDER BY ri.next_run_at ASC
            LIMIT ${BATCH_SIZE}`,
        );
        if (due.rows.length === 0) { emptied = true; break; }
        batches += 1;
        considered += due.rows.length;
        for (const r of due.rows) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const result = await materializeOne(r.id);
            if (result.skipped) continue;
            materialized++;

            const { schedule, invoice } = result;

            // Autopay: with an active client approval for this series the
            // new invoice is charged to the approved card right away (one
            // claim + one PaymentIntent per attempt, see api/_lib/autopay.js).
            // Paid -> receipt instead of an invoice email. Declined -> the
            // invoice goes out with a pay link and a friendly note. No
            // approval (or one that can't be used) -> the normal path below.
            let ap = { outcome: 'no_consent' };
            try {
              // eslint-disable-next-line no-await-in-loop
              ap = await chargeInvoiceAutopay({ workspaceId: invoice.workspace_id, invoiceId: invoice.id });
            } catch (apErr) {
              // eslint-disable-next-line no-console
              console.error('[cron/recurring] autopay failed:', apErr.message);
              try { reportError(apErr); } catch { /* ignore */ }
              ap = { outcome: 'error' };
            }
            // 'on_hold': the business is on a risk hold; nothing is charged or sent.
            if (['succeeded', 'processing', 'failed', 'unknown', 'claimed_elsewhere', 'on_hold'].includes(ap.outcome)) {
              if (ap.outcome === 'succeeded' || ap.outcome === 'processing') charged++;
              if (ap.outcome === 'failed') { chargeFailed++; if (ap.emailed) sent++; }
              continue;
            }

            // Owner-side push: a new invoice just dropped into Finance -
            // worth a heads-up even when auto_send delivered it to the
            // client. Type 'payments' so it inherits the same per-user
            // opt-out as paid-invoice pushes.
            notifyOwnerSafe({
              workspaceId: invoice.workspace_id,
              type: 'payments',
              payload: {
                title: 'Recurring invoice issued',
                body: `${invoice.number} · ${schedule.client_name || schedule.client_email || 'a client'}`,
                url: `/finance?invoice=${invoice.id}`,
                tag: `recurring-issued-${invoice.id}`,
              },
            });

            if (!schedule.auto_send) continue;
            // Auto-send: skip if no email on file. Unsent invoices stay
            // 'draft' so the owner can review + send manually.
            if (!schedule.client_email) continue;
            try {
              // eslint-disable-next-line no-await-in-loop
              await autoSendInvoice({ schedule, invoice, getBranding });
              sent++;
            } catch (sendErr) {
              // eslint-disable-next-line no-console
              console.error('[cron/recurring] send failed:', sendErr.message);
              errors++;
              // Tell the owner: the "issued" push above went out before the
              // send was tried, and the invoice is about to go back to draft.
              notifyOwnerSafe({
                workspaceId: invoice.workspace_id,
                type: 'payments',
                payload: {
                  title: 'Invoice not sent',
                  body: `${invoice.number} could not be emailed to ${schedule.client_name || schedule.client_email || 'your client'}. It is saved as a draft.`,
                  url: `/finance?invoice=${invoice.id}`,
                  tag: `recurring-unsent-${invoice.id}`,
                },
              });
              // Revert the invoice from 'sent' back to 'draft' so the
              // owner sees it as undelivered (autoSendInvoice flips
              // status + mints a token before sending). Without this, a
              // Resend outage leaves a forever-pending "sent" invoice
              // that the owner thinks landed in the client's inbox.
              // Best-effort - if the rollback itself fails we've still
              // logged the original send error.
              try {
                // eslint-disable-next-line no-await-in-loop
                await sql`
                  UPDATE invoices SET
                    status = 'draft',
                    view_token_hash = NULL,
                    sent_at = NULL,
                    updated_at = NOW()
                  WHERE id = ${invoice.id} AND workspace_id = ${invoice.workspace_id}
                    AND status = 'sent'
                `;
              } catch (rollbackErr) {
                // eslint-disable-next-line no-console
                console.error('[cron/recurring] rollback also failed:', rollbackErr.message);
              }
            }
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error('[cron/recurring] materialize failed:', err.message);
            errors++;
            try { reportError(err); } catch { /* ignore */ }
          }
          if (Date.now() >= deadline) break;
        }
      }
    });

    // Scheduled autopay retries + charges whose answer never came back.
    // Shard 0 only, so parallel shards never sweep the same rows (the
    // per-invoice claim would make that safe anyway).
    if (!shard) {
      try {
        autopaySweep = await runAutopaySweep({ deadline: Date.now() + 60_000 });
      } catch (sweepErr) {
        // eslint-disable-next-line no-console
        console.error('[cron/recurring] autopay sweep failed:', sweepErr.message);
        try { reportError(sweepErr); } catch { /* ignore */ }
      }
    }

    const terminatedBy = terminationReason({ emptied, hitCap: false });
    return ok(res, { shard, shards, batches, considered, materialized, sent, errors, charged, chargeFailed, autopaySweep, terminatedBy });
  } catch (err) {
    return serverError(res, err);
  }
}

// Mirror of /api/invoices/send.js but called server-side. Stamps a
// view token on the invoice, emails the client, drops a thread
// message - same flow the owner would trigger by hand.
async function autoSendInvoice({ schedule, invoice, getBranding = fetchBranding }) {
  if (!invoice.client_email) return;
  const rawToken = generateRawToken(32);
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const totals = computeTotals(invoice.items, invoice.tax_rate, invoice.discount);
  const newActivity = [
    ...(invoice.activity || []),
    { ts: new Date().toISOString(), kind: 'sent', text: `Auto-sent (recurring): ${schedule.name}` },
  ];
  // Order matters: mark the invoice 'sent' (so the token in the
  // email actually resolves at /invoice/:token), then send. If the
  // email throws, REVERT to 'draft' + clear the token so the owner
  // can re-send by hand from the Finance page. Without this, a
  // Postmark hiccup leaves the schedule advanced and the invoice
  // marked sent - but the client never received anything and the
  // owner has no idea anything went wrong.
  await sql`
    UPDATE invoices SET
      view_token_hash = ${tokenHash},
      status = 'sent',
      sent_at = NOW(),
      activity = ${JSON.stringify(newActivity)}::jsonb,
      updated_at = NOW()
    WHERE id = ${invoice.id}
  `;
  const link = `${appUrl()}/invoice/${encodeURIComponent(rawToken)}`;
  const branding = await getBranding(invoice.workspace_id);
  const business = branding.businessName;
  try {
    const out = await sendEmailToClient({
    clientId: invoice.client_id, type: 'receipts',
    to: invoice.client_email,
    subject: `Invoice ${invoice.number}${business ? ' from ' + business : ''} · ${fmtMoney(totals.total)}`,
    replyTo: branding.replyTo,
    html: emailShell({
      heading: `Invoice ${invoice.number}`,
      body: `<p>Hi ${escapeHtml(invoice.client_name)},</p>
             <p>This is your recurring invoice for <b>${fmtMoney(totals.total)}</b>${invoice.due_date ? ', due ' + escapeHtml(new Date(invoice.due_date).toLocaleDateString()) : ''}.</p>
             <p>Open the invoice to review the line items.</p>`,
      ctaText: 'View invoice',
      ctaUrl: link,
      footer: `Reply to this email if anything looks off.`,
      branding,
    }),
  });
  // The sender reports a failed send by returning ok: false; it does not
  // throw. Without this check the invoice stayed marked "sent" with a
  // live link nobody had been given, and the revert below never ran.
  // (An invoice email is a receipt-class email: the client's email
  // switches and the daily limit never hold it back, so "not sent" here
  // always means the send itself failed.)
  if (out?.ok === false) throw new Error(out.reason || 'email send failed');
  // Client push so the auto-issued invoice doesn't depend solely on
  // an email landing in their inbox.
  if (invoice.client_id) {
    notifyClientSafe({
      clientId: invoice.client_id, type: 'payments',
      payload: {
        title: `New invoice · ${business || 'your provider'}`,
        body: `${invoice.number} · ${fmtMoney(totals.total)}${invoice.due_date ? ` · due ${new Date(invoice.due_date).toLocaleDateString()}` : ''}`,
        url: '/me/invoices',
        tag: `invoice-recurring-${invoice.id}`,
      },
    });
  }
  } catch (emailErr) {
    // Email send failed → revert the invoice to draft so the owner
    // sees it back in their queue. Keep the activity entry as
    // evidence the system tried (so the Finance audit trail isn't
    // erased). Re-throw so the outer cron loop records this as an
    // error and so the schedule's next_run isn't advanced past it.
    const failActivity = [
      ...newActivity,
      { ts: new Date().toISOString(), kind: 'send-failed', text: `Auto-send failed: ${emailErr.message || 'email error'}` },
    ];
    await sql`
      UPDATE invoices SET
        view_token_hash = NULL,
        status = 'draft',
        sent_at = NULL,
        activity = ${JSON.stringify(failActivity)}::jsonb,
        updated_at = NOW()
      WHERE id = ${invoice.id}
    `;
    throw emailErr;
  }
  // Best-effort thread message.
  try {
    if (invoice.client_id) {
      const t = await sql`
        INSERT INTO message_threads (workspace_id, client_id)
        VALUES (${invoice.workspace_id}, ${invoice.client_id})
        ON CONFLICT (workspace_id, client_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id
        RETURNING id
      `;
      const threadId = t.rows[0].id;
      const meta = { invoiceId: invoice.id, number: invoice.number, total: totals.total, recurring: true };
      const text = `Recurring invoice ${invoice.number} sent · ${fmtMoney(totals.total)}`;
      await sql`
        INSERT INTO messages (thread_id, sender, text, kind, meta)
        VALUES (${threadId}, 'system', ${text}, 'invoice-sent', ${JSON.stringify(meta)}::jsonb)
      `;
      await sql`
        UPDATE message_threads SET
          last_message_at = NOW(),
          last_message_preview = ${text},
          unread_client = unread_client + 1
        WHERE id = ${threadId}
      `;
    }
  } catch (msgErr) {
    // eslint-disable-next-line no-console
    console.error('[cron/recurring] thread message failed:', msgErr.message);
  }
}

export default trackCron('recurring-invoices', handler);
