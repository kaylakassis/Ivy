// Membership payments as revenue.
//
// Every revenue figure in the app (Finance, the dashboard, goals, the
// weekly recap, the tax and accounting exports, a client's lifetime value)
// reads PAID INVOICES. A membership payment never made one: the payment
// provider charged the member, the money reached the business, and no
// number in the app moved. This records each membership payment as a paid
// invoice, so all of those figures include it without changing how any of
// them is worked out.
//
// One invoice per payment the provider took:
//   • source 'membership', source_id the provider's own id for the payment
//     (a Stripe invoice id, or 'paypal:<sale id>'). A unique index on
//     (workspace_id, source, source_id) makes recording safe to repeat, so
//     the two Stripe events for one payment, a webhook retry, the catch-up
//     on a subscription event and the daily reconcile all land on one row.
//   • total = what the member was charged BEFORE tax the processor added;
//     paid_amount = what was actually collected. invoice_net_revenue caps
//     at the total, so tax collected for the state is not counted as
//     income (the same rule as an invoice paid through Stripe Checkout).
//   • the payment's row in invoice_payments is written by the same
//     statement, so a refund made in Stripe (charge.refunded) or from the
//     invoice in the app lowers the figure like any other invoice.
//   • dated when the provider says it was paid, not when it was recorded,
//     so payments from before this existed land in the right month.
//
// Nothing is emailed or pushed: the provider already sends the member a
// receipt, and catching up on history must not message anyone.
//
// Three ways a Stripe payment gets here, any of which is enough:
//   1. invoice.paid / invoice.payment_succeeded on either Stripe webhook
//      (instant, once the event is switched on for the endpoint);
//   2. the customer.subscription.* events the app already receives, which
//      look at the subscription's latest invoice (covers the first payment
//      and the case where the payment event beat the membership row);
//   3. the daily Stripe reconcile, which also reads each membership's
//      whole payment history once (client_memberships.revenue_synced_to).
//
// Stripe changed the invoice object in 2025 (the "basil" API versions):
// invoice.subscription, invoice.payment_intent and invoice.tax are gone;
// the subscription is under invoice.parent, payments are a list that has
// to be asked for, and tax is total_taxes. Which shape arrives depends on
// the Stripe account, so both are read here.
import { sql } from './db.js';
import { stripeFetch } from './stripe.js';
import { workspaceTimeZone } from './calendar.js';
import { todayISOInZone } from './tz.js';
import { applyRefundToPayment } from './invoiceLedger.js';

export const MEMBERSHIP_SOURCE = 'membership';

const idOf = (v) => (typeof v === 'string' ? v : (v && typeof v.id === 'string' ? v.id : null));
const whole = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)) : 0);
const dollars = (cents) => Math.round(Number(cents || 0)) / 100;
const fmtMoney = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// One Stripe invoice, either shape, as the few facts this needs.
// payments is null when the object does not say how it was paid (the newer
// shape leaves the list out unless it is asked for).
export function readStripeInvoice(inv) {
  if (!inv || typeof inv !== 'object') return { id: null };
  const line = inv.lines?.data?.[0] || null;
  const subscriptionId = idOf(inv.subscription)
    || idOf(inv.parent?.subscription_details?.subscription)
    || idOf(inv.subscription_details?.subscription)
    || idOf(line?.subscription)
    || idOf(line?.parent?.subscription_item_details?.subscription)
    || null;
  const metadata = inv.parent?.subscription_details?.metadata
    || inv.subscription_details?.metadata
    || null;

  const amountPaidCents = whole(inv.amount_paid);
  const totalCents = whole(inv.total);
  let taxCents = 0;
  if (Array.isArray(inv.total_taxes)) taxCents = inv.total_taxes.reduce((n, t) => n + whole(t?.amount), 0);
  else if (Array.isArray(inv.total_tax_amounts)) taxCents = inv.total_tax_amounts.reduce((n, t) => n + whole(t?.amount), 0);
  else if (inv.tax != null) taxCents = whole(inv.tax);
  const netCents = inv.total_excluding_tax != null
    ? Math.max(0, whole(inv.total_excluding_tax))
    : Math.max(0, totalCents - taxCents);

  let payments = null;
  if (Array.isArray(inv.payments?.data)) {
    payments = inv.payments.data
      .filter((p) => p && p.status === 'paid' && whole(p.amount_paid) > 0)
      .map((p) => ({ id: idOf(p.payment?.payment_intent) || idOf(p.payment?.charge) || null, cents: whole(p.amount_paid) }));
  } else if (inv.payment_intent || inv.charge) {
    payments = [{ id: idOf(inv.payment_intent) || idOf(inv.charge), cents: amountPaidCents }];
  }

  const paidSec = Number(inv.status_transitions?.paid_at) || Number(inv.created) || null;
  return {
    id: typeof inv.id === 'string' ? inv.id : null,
    subscriptionId,
    metadata,
    status: inv.status || null,
    number: typeof inv.number === 'string' && inv.number.trim() ? inv.number.trim().slice(0, 60) : null,
    currency: String(inv.currency || 'usd').toUpperCase(),
    amountPaidCents,
    netCents,
    taxCents: Math.max(0, totalCents - netCents),
    paidAt: paidSec ? new Date(paidSec * 1000) : new Date(),
    periodStart: Number(line?.period?.start) || null,
    periodEnd: Number(line?.period?.end) || null,
    payments,
  };
}

async function alreadyRecorded(workspaceId, sourceId) {
  const r = await sql`
    SELECT 1 FROM invoices
     WHERE workspace_id = ${workspaceId} AND source = ${MEMBERSHIP_SOURCE} AND source_id = ${sourceId}
     LIMIT 1
  `;
  return r.rows.length > 0;
}

async function membershipForSubscription(workspaceId, subscriptionId) {
  return (await sql`
    SELECT cm.id, cm.client_id, cm.membership_name, cm.revenue_synced_to,
           c.name AS client_name, c.email AS client_email
      FROM client_memberships cm
      LEFT JOIN clients c ON c.id = cm.client_id AND c.workspace_id = cm.workspace_id
     WHERE cm.workspace_id = ${workspaceId} AND cm.stripe_subscription_id = ${subscriptionId}
     LIMIT 1
  `).rows[0] || null;
}

// A Stripe hiccup is worth another try later; a request Stripe will never
// accept (an id it does not know, a field this account's version lacks)
// is not.
const worthRetrying = (err) => !err?.status || err.status === 429 || err.status >= 500;

// GET with an expand list; an account on an older Stripe version refuses
// an expand it does not know (400), so ask again without it.
async function stripeGet(path, params, expand, creds) {
  const qs = (withExpand) => {
    const p = new URLSearchParams(params || {});
    if (withExpand) for (const e of expand || []) p.append('expand[]', e);
    const s = p.toString();
    return s ? `${path}?${s}` : path;
  };
  try {
    return await stripeFetch(qs(true), { secretKey: creds.secretKey, stripeAccount: creds.stripeAccount });
  } catch (err) {
    if (err?.status !== 400 || !(expand || []).length) throw err;
    return stripeFetch(qs(false), { secretKey: creds.secretKey, stripeAccount: creds.stripeAccount });
  }
}

function fmtDay(sec, timeZone) {
  if (!sec) return null;
  try {
    return new Date(sec * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone });
  } catch {
    return new Date(sec * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
}

const METHOD_BY_STRIPE_TYPE = { card: 'card', link: 'card', us_bank_account: 'ach', ach_debit: 'ach', ach_credit_transfer: 'ach' };
const METHOD_WORDS = { card: 'card', ach: 'bank transfer', paypal: 'PayPal', other: 'online payment' };

// The row itself. `payments` is [{ id, cents }] and adds up to paidCents;
// each becomes a ledger row. Returns the new invoice's id, or null when
// this payment is already recorded.
async function insertMembershipInvoice({
  workspaceId, membership, sourceId, number, fallbackNumber, currency,
  netCents, paidCents, taxCents, paidAt, periodStart, periodEnd,
  paidMethod, ledgerProvider, payments, stripePaymentIntent,
}) {
  const tz = await workspaceTimeZone(workspaceId);
  const day = todayISOInZone(tz, paidAt);
  const from = fmtDay(periodStart, tz);
  const to = fmtDay(periodEnd, tz);
  const name = String(membership.membership_name || 'Membership').slice(0, 120);
  const description = `Membership: ${name}${from && to && from !== to ? ` (${from} to ${to})` : ''}`;
  const items = [{ id: 'membership', description, quantity: 1, rate: dollars(netCents) }];
  const paid = dollars(paidCents);
  const activity = [{
    ts: paidAt.toISOString(),
    kind: 'paid',
    text: `Membership payment by ${METHOD_WORDS[paidMethod] || METHOD_WORDS.other} · ${fmtMoney(paid)}`
      + (taxCents > 0 ? ` including ${fmtMoney(dollars(taxCents))} sales tax` : ''),
  }];
  const ledger = payments.map((p) => ({ id: p.id || null, amount: dollars(p.cents) })).filter((p) => p.amount > 0);

  const attempt = (num) => sql`
    WITH ins AS (
      INSERT INTO invoices (
        workspace_id, number, client_id, client_name, client_email,
        issue_date, due_date, items, tax_rate, discount, notes,
        status, paid_at, paid_amount, paid_method, stripe_payment_intent,
        activity, currency, source, source_id
      ) VALUES (
        ${workspaceId}, ${num},
        ${membership.client_id || null},
        ${String(membership.client_name || 'Member').slice(0, 200)},
        ${membership.client_email ? String(membership.client_email).slice(0, 200) : null},
        ${day}, ${day},
        ${JSON.stringify(items)}::jsonb, 0, 0,
        'Recorded automatically from a membership payment.',
        'paid', ${paidAt.toISOString()}, ${paid}, ${paidMethod}, ${stripePaymentIntent || null},
        ${JSON.stringify(activity)}::jsonb, ${currency},
        ${MEMBERSHIP_SOURCE}, ${sourceId}
      )
      ON CONFLICT (workspace_id, source, source_id) WHERE source IS NOT NULL AND source_id IS NOT NULL DO NOTHING
      RETURNING id, workspace_id, currency
    ), led AS (
      INSERT INTO invoice_payments (workspace_id, invoice_id, provider, provider_payment_id, amount, currency)
      SELECT ins.workspace_id, ins.id, ${ledgerProvider}, p.id, p.amount, ins.currency
        FROM ins, jsonb_to_recordset(${JSON.stringify(ledger)}::jsonb) AS p(id text, amount numeric)
      ON CONFLICT DO NOTHING
    )
    SELECT id FROM ins
  `;

  let out;
  try {
    out = await attempt(number);
  } catch (err) {
    // The business already has an invoice with this number (numbers are
    // unique per business): keep the payment, under a number of its own.
    if (err?.code !== '23505' || number === fallbackNumber) throw err;
    out = await attempt(fallbackNumber);
  }
  return out.rows[0]?.id || null;
}

// Record one paid Stripe subscription invoice as a paid invoice.
//   'recorded'         a new paid invoice now exists
//   'already'          this payment was recorded before
//   'no-membership'    the subscription is not a membership of this business
//                      (a program subscription, one made outside the app, or
//                      a membership row that does not exist yet)
//   'not-paid'         nothing was collected (unpaid, a free period, credit)
//   'not-subscription' not an invoice for a subscription
// creds ({ secretKey, stripeAccount }) lets it ask Stripe for the payment
// id and for any refund already made; without them the payment is still
// recorded. Throws only on a Stripe failure worth retrying.
export async function recordStripeMembershipPayment({ workspaceId, invoice, creds = null }) {
  let inv = readStripeInvoice(invoice);
  if (!workspaceId || !inv.id || !inv.subscriptionId) return 'not-subscription';
  if (inv.status !== 'paid' || !(inv.amountPaidCents > 0)) return 'not-paid';
  const membership = await membershipForSubscription(workspaceId, inv.subscriptionId);
  if (!membership) return 'no-membership';
  if (await alreadyRecorded(workspaceId, inv.id)) return 'already';

  const canAsk = !!(creds && creds.secretKey);
  if (!inv.payments && canAsk) {
    try {
      const full = await stripeGet(`/invoices/${encodeURIComponent(inv.id)}`, null, ['payments'], creds);
      const again = readStripeInvoice(full);
      if (again.id === inv.id && again.payments) inv = { ...inv, payments: again.payments };
    } catch (err) {
      if (worthRetrying(err)) throw err;
    }
  }
  // The payments must add up to what was collected (the ledger rule); if
  // they do not, or are unknown, it is one payment for the whole amount.
  let payments = (inv.payments || []).filter((p) => p.cents > 0);
  if (payments.reduce((n, p) => n + p.cents, 0) !== inv.amountPaidCents) {
    payments = [{ id: payments[0]?.id || null, cents: inv.amountPaidCents }];
  }

  // How it was paid, and whether any of it has already been given back
  // (a payment from before this existed may have been refunded since).
  let paidMethod = 'card';
  const refundedCents = new Map();
  if (canAsk) {
    for (const p of payments) {
      if (!p.id || !p.id.startsWith('pi_')) continue;
      try {
        const pi = await stripeGet(`/payment_intents/${encodeURIComponent(p.id)}`, null, ['latest_charge'], creds);
        const charge = pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
        const type = charge?.payment_method_details?.type;
        if (type) paidMethod = METHOD_BY_STRIPE_TYPE[type] || 'other';
        if (whole(charge?.amount_refunded) > 0) refundedCents.set(p.id, whole(charge.amount_refunded));
      } catch (err) {
        if (worthRetrying(err)) throw err;
      }
    }
  }

  // The whole Stripe id, so two payments can never share a fallback number.
  const fallbackNumber = `MEM-${inv.id.replace(/^in_/, '').slice(-40).toUpperCase()}`;
  const invoiceId = await insertMembershipInvoice({
    workspaceId, membership, sourceId: inv.id,
    number: inv.number || fallbackNumber, fallbackNumber,
    currency: inv.currency, netCents: inv.netCents, paidCents: inv.amountPaidCents, taxCents: inv.taxCents,
    paidAt: inv.paidAt, periodStart: inv.periodStart, periodEnd: inv.periodEnd,
    paidMethod, ledgerProvider: 'stripe', payments,
    stripePaymentIntent: payments.find((p) => p.id && p.id.startsWith('pi_'))?.id || null,
  });
  if (!invoiceId) return 'already';

  if (refundedCents.size > 0) {
    const rows = (await sql`
      SELECT id, provider_payment_id FROM invoice_payments
       WHERE workspace_id = ${workspaceId} AND invoice_id = ${invoiceId}
    `).rows;
    for (const row of rows) {
      const back = refundedCents.get(row.provider_payment_id);
      if (!back) continue;
      await applyRefundToPayment({
        workspaceId, paymentRowId: row.id, cumulative: dollars(back), activityText: ' to card (via Stripe)',
      });
    }
  }
  return 'recorded';
}

// The subscription's latest invoice, when it is paid and not recorded yet.
// Called on the subscription events the app already receives and by the
// daily reconcile (which passes the invoice already expanded, so this
// costs no Stripe call there). One database lookup when there is nothing
// new. Same results as recordStripeMembershipPayment, plus 'none'.
export async function recordLatestMembershipInvoice({ workspaceId, sub, creds = null }) {
  const latest = sub?.latest_invoice;
  const latestId = idOf(latest);
  if (!workspaceId || !sub?.id || !latestId) return 'none';
  if (await alreadyRecorded(workspaceId, latestId)) return 'already';
  if (latest && typeof latest === 'object') {
    return recordStripeMembershipPayment({ workspaceId, invoice: latest, creds });
  }
  if (!(await membershipForSubscription(workspaceId, sub.id))) return 'no-membership';
  if (!creds?.secretKey) return 'none';
  let invoice;
  try {
    invoice = await stripeGet(`/invoices/${encodeURIComponent(latestId)}`, null, ['payments'], creds);
  } catch (err) {
    if (worthRetrying(err)) throw err;
    return 'none';
  }
  return recordStripeMembershipPayment({ workspaceId, invoice, creds });
}

const HISTORY_PAGE = 100;
const HISTORY_MAX_PAGES = 20;

// Every paid invoice of one membership's subscription, read once. This is
// what records payments from before this existed. Stamps
// client_memberships.revenue_synced_to when it reaches the end; a run that
// is cut short (deadline) leaves the stamp alone and starts again next
// time, skipping what is already recorded. Returns how many were recorded.
export async function backfillMembershipHistory({ workspaceId, subscriptionId, creds, deadline = null }) {
  if (!workspaceId || !subscriptionId || !creds?.secretKey) return 0;
  const membership = await membershipForSubscription(workspaceId, subscriptionId);
  if (!membership || membership.revenue_synced_to) return 0;
  let recorded = 0;
  let startingAfter = null;
  for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
    const params = { subscription: subscriptionId, status: 'paid', limit: String(HISTORY_PAGE) };
    if (startingAfter) params.starting_after = startingAfter;
    const list = await stripeGet('/invoices', params, ['data.payments'], creds);
    const data = Array.isArray(list?.data) ? list.data : [];
    for (const invoice of data) {
      if (deadline && Date.now() >= deadline) return recorded;
      const result = await recordStripeMembershipPayment({ workspaceId, invoice, creds });
      if (result === 'recorded') recorded += 1;
    }
    if (!list?.has_more || data.length === 0) break;
    startingAfter = data[data.length - 1]?.id;
    if (!startingAfter) break;
  }
  await sql`
    UPDATE client_memberships SET revenue_synced_to = NOW()
     WHERE id = ${membership.id} AND workspace_id = ${workspaceId}
  `;
  return recorded;
}

// A PayPal membership payment (PAYMENT.SALE.COMPLETED on a subscription).
// PayPal refunds are not sent back through the app for these (a sale is
// not a capture), so the ledger row is the "recorded by hand" kind: the
// owner refunds in PayPal and records it on the invoice.
//   'recorded' | 'already' | 'no-membership' | 'not-paid'
export async function recordPaypalMembershipPayment({ parsed }) {
  const saleId = parsed?.providerData?.saleId;
  const cents = whole(parsed?.amountCents);
  if (!parsed?.subscriptionId || !saleId || !(cents > 0)) return 'not-paid';
  const membership = (await sql`
    SELECT cm.id, cm.workspace_id, cm.client_id, cm.membership_name,
           c.name AS client_name, c.email AS client_email
      FROM client_memberships cm
      LEFT JOIN clients c ON c.id = cm.client_id AND c.workspace_id = cm.workspace_id
     WHERE cm.paypal_subscription_id = ${parsed.subscriptionId}
     LIMIT 1
  `).rows[0];
  if (!membership) return 'no-membership';
  const workspaceId = membership.workspace_id;
  const sourceId = `paypal:${saleId}`;
  if (await alreadyRecorded(workspaceId, sourceId)) return 'already';
  const paidAt = parsed.paidAt && !Number.isNaN(new Date(parsed.paidAt).getTime()) ? new Date(parsed.paidAt) : new Date();
  const number = `MEM-${String(saleId).slice(-40).toUpperCase()}`;
  const invoiceId = await insertMembershipInvoice({
    workspaceId, membership, sourceId, number, fallbackNumber: `MEM-PP-${String(saleId).slice(-40).toUpperCase()}`,
    currency: String(parsed.currency || 'USD').toUpperCase(),
    netCents: cents, paidCents: cents, taxCents: 0,
    paidAt, periodStart: null, periodEnd: null,
    paidMethod: 'paypal', ledgerProvider: 'manual', payments: [{ id: null, cents }],
    stripePaymentIntent: null,
  });
  return invoiceId ? 'recorded' : 'already';
}
