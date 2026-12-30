// Shared Stripe checkout fulfillment used by BOTH webhook endpoints:
//   • api/webhooks/stripe/[workspaceId].js  (legacy Standard-OAuth/BYO keys)
//   • api/webhooks/stripe-platform.js       (Account-Links / Express)
//
// Why shared: gift-card issuance used to live ONLY in the legacy webhook
// (so Express workspaces charged buyers and never issued the card), and
// storefront-order completion lived ONLY in the platform webhook (so
// legacy workspaces stranded paid orders in 'pending'). Each fulfillment
// now has exactly one implementation reachable from whichever endpoint
// the workspace's events actually arrive at. Both are idempotent.
import crypto from 'node:crypto';
import { sql } from './db.js';
import { resolveMergedClientId } from './clientResolve.js';
import { generateCode, hashCode, normalizeCode } from './giftCards.js';
import { fetchBranding } from './branding.js';
import { sendEmail, sendEmailToUser, sendEmailToClient, sendEmailToClientByAddress, emailShell } from './email.js';
import { appUrl, generateRawToken } from './tokens.js';
import { notifyOwnerSafe } from './push.js';
import { markInvoicePaid } from './invoicePayments.js';
import { computeTotals } from './finance.js';
import { storeCardFromPaymentIntent } from './savedCards.js';
import { grantEnrollment, expiryFor } from './programs.js';
import { releaseProgramHolds, keepProgramHolds } from './programHolds.js';
import { reportError } from './monitoring.js';
import { notifyPurchaseRefunded, clientContact } from './purchaseRefundNotify.js';
import { tryConsumeQuota, dailyCapsFor } from './usageCounters.js';
import { decrementStock } from './products.js';

function fmtMoney(n) {
  return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Issue a gift card from a completed checkout session with
// metadata.purpose='gift_card'. Idempotent on the payment intent.
// Returns a small result object for the webhook's response body.
//
// countEmail: the gift card email goes to an address the BUYER typed, with
// the buyer's own message in it, and is sent directly (it is the thing they
// bought, so no email preference applies). On the webhook a business runs
// on its own Stripe keys, that business can produce real paid checkouts at
// will, so there the email is counted against the business's daily email
// allowance like every other email it causes. Over the allowance nothing
// is issued and this throws EMAIL_LIMIT_CODE: the event is sent again
// later and the card goes out once the allowance resets.
export const EMAIL_LIMIT_CODE = 'email_limit_reached';
export async function issueGiftCardFromSession({ workspaceId, session, countEmail = false }) {
  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent : session.payment_intent?.id || null;
  if (paymentIntentId) {
    const dup = await sql`
      SELECT id FROM gift_cards
       WHERE stripe_payment_intent = ${paymentIntentId}
         AND workspace_id = ${workspaceId}
       LIMIT 1
    `;
    if (dup.rows.length > 0) {
      return { ignored: 'gift card already issued for this PI' };
    }
  }
  // The card is worth what the buyer paid. metadata.amount_cents is what
  // our checkout asked for; amount_total is what Stripe actually charged.
  // Fall back so a session minted without the metadata can never insert a
  // $0 card (CHECK violation → 500 → Stripe retries forever).
  const amountCents = Number(session.metadata?.amount_cents || 0)
    || Number(session.amount_total || 0);
  if (amountCents <= 0) return { ignored: 'gift card amount missing' };
  if (countEmail) {
    const q = await tryConsumeQuota(workspaceId, 'email', (await dailyCapsFor(workspaceId)).email);
    if (!q.ok) {
      console.warn(`[fulfillment] workspace ${workspaceId} hit the daily email cap; gift card not issued yet`);
      throw Object.assign(new Error('Daily email limit reached; the gift card will be issued when it resets'), { code: EMAIL_LIMIT_CODE });
    }
  }
  const senderName  = session.metadata?.sender_name || null;
  const senderEmail = session.metadata?.sender_email || null;
  const recipName   = session.metadata?.recipient_name || null;
  const recipEmail  = session.metadata?.recipient_email || null;
  const giftMsg     = session.metadata?.gift_message || null;
  const rawCode = generateCode();
  const norm = normalizeCode(rawCode);
  const codeHash = hashCode(norm);
  const codeLast4 = norm.slice(-4);
  const ins = await sql`
    INSERT INTO gift_cards (
      workspace_id, code_hash, code_last4,
      original_amount_cents, balance_cents,
      stripe_payment_intent,
      sender_name, sender_email, recipient_name, recipient_email, message,
      status
    ) VALUES (
      ${workspaceId}, ${codeHash}, ${codeLast4},
      ${amountCents}, ${amountCents},
      ${paymentIntentId},
      ${senderName}, ${senderEmail}, ${recipName}, ${recipEmail}, ${giftMsg},
      'active'
    )
    RETURNING *
  `;
  // Email the recipient with the raw code. We never store it -
  // this is the only moment it's available, so it MUST reach a person
  // before this function reports success: a card whose code nobody holds
  // is money taken for nothing, and nothing can show the code again.
  //   1. the recipient (the normal case)
  //   2. if that email cannot be sent, the buyer, with a note to pass it on
  //   3. if neither can be sent, the card is taken back and this throws, so
  //      the payment provider's retry issues a fresh code and tries again
  let codeWentTo = null;
  try {
    if (recipEmail) {
      const branding = await fetchBranding(workspaceId);
      const sent = await sendEmail({
        to: recipEmail,
        subject: `You got a gift card from ${senderName || branding.businessName || 'a friend'}`,
        replyTo: branding.replyTo,
        html: emailShell({
          heading: `🎁 A gift card for you`,
          body: `<p>Hi ${escapeHtml(recipName || '')},</p>
            <p><strong>${escapeHtml(senderName || 'Someone')}</strong> sent you a gift card to spend with <strong>${escapeHtml(branding.businessName || 'us')}</strong>.</p>
            ${giftMsg ? `<blockquote style="margin:16px 0;padding:12px 16px;border-left:3px solid #C7BFA8;background:#F6F5F1;border-radius:6px;font-size:14px;line-height:1.55;color:#3F3D38;white-space:pre-wrap;">${escapeHtml(giftMsg)}</blockquote>` : ''}
            <p style="font-size:13px;color:#85827B;">Card balance:</p>
            <div style="font-size:28px;font-weight:600;font-family:'Neue Haas Grotesk Display','Helvetica Neue',Helvetica,Arial,sans-serif;letter-spacing:-0.02em;color:#141414;">$${(amountCents / 100).toFixed(2)}</div>
            <p style="font-size:13px;color:#85827B;margin-top:18px;">Your code:</p>
            <div style="font-family:ui-monospace,monospace;font-size:18px;font-weight:600;letter-spacing:0.04em;padding:10px 14px;background:#F6F5F1;border:1px solid #E8E4DC;border-radius:8px;display:inline-block;">${escapeHtml(rawCode)}</div>
            <p style="font-size:12px;color:#85827B;margin-top:18px;">Apply it on your booking page during checkout. Save this email - the code is shown only here.</p>`,
          ctaText: 'Visit booking page',
          ctaUrl: appUrl(),
          footer: `Sent by ${escapeHtml(branding.businessName || 'an Ivy business')}.`,
          branding,
        }),
      });
      // sendEmail refuses some addresses without throwing (a deleted
      // account's address): that is not a delivery.
      if (sent?.skipped) throw new Error(`not sent (${sent.skipped})`);
      codeWentTo = 'recipient';
    }
  } catch (mailErr) {
    console.error('[fulfillment] gift card email failed:', mailErr.message);
  }
  if (!codeWentTo && senderEmail) {
    try {
      await sendGiftCardCodeToBuyer({ workspaceId, senderName, senderEmail, recipName, recipEmail, amountCents, rawCode });
      codeWentTo = 'buyer';
    } catch (mailErr) {
      console.error('[fulfillment] gift card code to buyer failed:', mailErr.message);
    }
  }
  if (!codeWentTo) {
    await sql`DELETE FROM gift_cards WHERE id = ${ins.rows[0].id} AND workspace_id = ${workspaceId}`;
    throw new Error('Gift card code could not be emailed to the recipient or the buyer; the card was not issued and will be retried');
  }
  // The buyer gets a receipt (the code itself only ever goes to the
  // recipient). Skipped when the buyer is also the recipient - that one
  // email already shows the amount - and when the buyer was just sent the
  // code itself, which is their receipt. Once per purchase: this runs only
  // on the INSERT that issued the card.
  if (codeWentTo === 'recipient' && senderEmail && String(senderEmail).toLowerCase() !== String(recipEmail || '').toLowerCase()) {
    try {
      await sendGiftCardBuyerReceipt({ workspaceId, senderName, senderEmail, recipName, recipEmail, amountCents });
    } catch (mailErr) {
      console.error('[fulfillment] gift card receipt failed:', mailErr.message);
    }
  }
  notifyOwnerSafe({
    workspaceId,
    type: 'payments',
    payload: {
      title: '🎁 Gift card sold',
      body: `${senderName || 'Someone'} bought a $${(amountCents / 100).toFixed(2)} card for ${recipName || recipEmail || 'a recipient'}.`,
      url: '/finance',
      tag: `gc-${ins.rows[0].id}`,
    },
  });
  return { marked: 'gift-card-issued' };
}

// The recipient's email could not be sent (a mistyped address, a full
// inbox, the mail service refusing it). The buyer paid, so the buyer gets
// the code and is asked to pass it on. Sent directly, not through the
// client's email preferences: this is the thing they bought.
async function sendGiftCardCodeToBuyer({ workspaceId, senderName, senderEmail, recipName, recipEmail, amountCents, rawCode }) {
  const branding = await fetchBranding(workspaceId);
  const business = branding.businessName || 'the business';
  const who = recipName || recipEmail || 'the recipient';
  const sent = await sendEmail({
    to: senderEmail,
    subject: `Your gift card for ${who}: here is the code`,
    replyTo: branding.replyTo,
    html: emailShell({
      heading: 'Your gift card code',
      branding,
      body: `<p>Hi ${escapeHtml((senderName || '').split(/\s+/)[0] || 'there')},</p>
        <p>Your payment of <strong>${fmtMoney(amountCents / 100)}</strong> to <strong>${escapeHtml(business)}</strong> went through.</p>
        <p>We could not deliver the gift card email to ${escapeHtml(who)}${recipEmail ? ` (${escapeHtml(recipEmail)})` : ''}, so here is the code for you to pass on.</p>
        <p style="font-size:13px;color:#85827B;margin-top:18px;">Gift card code:</p>
        <div style="font-family:ui-monospace,monospace;font-size:18px;font-weight:600;letter-spacing:0.04em;padding:10px 14px;background:#F6F5F1;border:1px solid #E8E4DC;border-radius:8px;display:inline-block;">${escapeHtml(rawCode)}</div>
        <p style="font-size:13px;color:#85827B;margin-top:18px;">Card balance: <strong>${fmtMoney(amountCents / 100)}</strong></p>
        <p>${escapeHtml(who)} can apply it when booking with ${escapeHtml(business)}. Keep this email: the code is shown only here.</p>
        <p>This email is also your receipt.</p>`,
      footer: `Questions about this purchase? Reply to this email to reach ${escapeHtml(business)}.`,
    }),
  });
  if (sent?.skipped) throw new Error(`not sent (${sent.skipped})`);
}

async function sendGiftCardBuyerReceipt({ workspaceId, senderName, senderEmail, recipName, recipEmail, amountCents }) {
  const branding = await fetchBranding(workspaceId);
  const business = branding.businessName || 'the business';
  const who = recipName || recipEmail || 'the recipient';
  await sendEmailToClientByAddress({
    workspaceId, email: senderEmail, type: 'receipts',
    subject: `Receipt: gift card for ${who} · ${fmtMoney(amountCents / 100)}`,
    replyTo: branding.replyTo,
    html: emailShell({
      heading: 'Thanks for your gift card purchase',
      branding,
      body: `<p>Hi ${escapeHtml((senderName || '').split(/\s+/)[0] || 'there')},</p>
        <p>Your payment of <strong>${fmtMoney(amountCents / 100)}</strong> to <strong>${escapeHtml(business)}</strong> went through, and a gift card for that amount is on its way.</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0;border-collapse:collapse;font-size:14px;line-height:1.55;">
          <tr><td style="padding:6px 16px 6px 0;color:#85827B;">Gift card</td><td style="padding:6px 0;font-weight:600;">${fmtMoney(amountCents / 100)}</td></tr>
          <tr><td style="padding:6px 16px 6px 0;color:#85827B;">Sent to</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(who)}${recipEmail && recipName ? ` (${escapeHtml(recipEmail)})` : ''}</td></tr>
        </table>
        <p>${escapeHtml(who)} has been emailed the code and can apply it when booking with ${escapeHtml(business)}. For their privacy the code is only in their email.</p>
        <p>This email is your receipt.</p>`,
      footer: `Questions about this purchase? Reply to this email to reach ${escapeHtml(business)}.`,
    }),
  });
}

// Mark a storefront order paid + decrement tracked stock, from a
// succeeded payment intent carrying metadata.order_id. Idempotent:
// the UPDATE only matches status='pending'.
export async function markOrderPaidFromPI({ workspaceId, pi }) {
  const orderId = pi.metadata?.order_id;
  if (!orderId) return { ignored: 'no order_id' };
  const upd = await sql`
    UPDATE orders
       SET status = 'paid', paid_at = NOW(),
           stripe_payment_intent = ${pi.id}, updated_at = NOW()
     WHERE id = ${orderId} AND workspace_id = ${workspaceId}
       AND status = 'pending'
     RETURNING items, total, customer_name, customer_email, client_id
  `;
  if (upd.rows.length === 0) {
    return { ignored: 'order already paid or not found' };
  }
  const o = upd.rows[0];
  const items = Array.isArray(o.items) ? o.items : [];
  // Stock is TAKEN here, per product, with a guarded update that only
  // succeeds while enough is left (decrementStock). It used to be
  // subtracted and clamped at zero, so two people who both paid for the
  // last unit were both told it was theirs and the count just read 0.
  // Now the second payment finds nothing to take: the order is still
  // recorded as paid (the money did arrive), and the owner is told which
  // items could not be taken from stock so they can refund or restock.
  const wanted = new Map();
  for (const it of items) {
    const qty = Math.max(0, Math.ceil(Number(it.qty) || 0));
    if (!it.productId || qty === 0) continue;
    const cur = wanted.get(it.productId) || { name: it.name, qty: 0 };
    cur.qty += qty;
    wanted.set(it.productId, cur);
  }
  const short = [];
  for (const [productId, w] of wanted) {
    const tracked = (await sql`
      SELECT 1 FROM products WHERE id = ${productId} AND workspace_id = ${workspaceId} AND track_stock = TRUE
    `).rows.length > 0;
    if (!tracked) continue;   // deleted since, or stock is not counted
    if (!(await decrementStock({ workspaceId, productId, qty: w.qty }))) short.push(w);
  }
  notifyOwnerSafe({
    workspaceId, type: 'payments',
    payload: {
      title: 'Order paid 💸',
      body: `${o.customer_name} · $${Number(o.total).toFixed(2)}`,
      url: '/finance',
      tag: `order-paid-${orderId}`,
    },
  });
  if (short.length > 0) await tellOwnerOrderShort({ workspaceId, orderId, order: o, short });
  return { applied: 'order-paid', ...(short.length ? { outOfStock: short.length } : {}) };
}

// A paid order that stock could not cover (someone else paid for the last
// one first). Push and email: the owner has to act on it.
async function tellOwnerOrderShort({ workspaceId, orderId, order, short }) {
  const list = short.map((s) => `${s.qty} x ${String(s.name || 'an item').slice(0, 80)}`).join(', ');
  const who = String(order.customer_name || 'A customer').slice(0, 80);
  notifyOwnerSafe({
    workspaceId, type: 'payments',
    payload: {
      title: 'Paid order, not enough stock',
      body: `${who} paid for ${list}, but there was not enough left in stock. Refund them or restock.`,
      url: '/finance',
      tag: `order-short-${orderId}`,
    },
  });
  try {
    const owner = (await sql`
      SELECT u.id, u.email FROM workspaces w JOIN users u ON u.id = w.owner_id
       WHERE w.id = ${workspaceId} AND u.deleted_at IS NULL LIMIT 1
    `).rows[0];
    if (!owner?.email) return;
    await sendEmailToUser({
      userId: owner.id, type: 'payments', to: owner.email,
      subject: `A paid order could not be filled from stock (${who})`,
      html: emailShell({
        heading: 'A paid order needs your attention',
        body: `<p>${escapeHtml(who)}${order.customer_email ? ` (${escapeHtml(order.customer_email)})` : ''} paid ${escapeHtml(fmtMoney(order.total))} for an order, but there was not enough left in stock for: <strong>${escapeHtml(list)}</strong>.</p>
          <p>This happens when someone else pays for the last one a moment earlier. The stock count was not changed for these items. Please refund the customer from your payment account, or restock and send the order.</p>`,
        ctaText: 'Open Money',
        ctaUrl: `${appUrl()}/finance`,
      }),
    });
  } catch (err) {
    console.warn('[shop] out-of-stock notice failed:', err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Checkout session fulfilment (shared by both Stripe webhooks)
// ─────────────────────────────────────────────────────────────────────
//
// Stripe's dynamic payment methods mean a client can now pay an invoice by
// ACH Direct Debit. For those, checkout.session.completed arrives with
// payment_status 'unpaid' - the debit was authorised, the money settles up
// to 4 business days later, and Stripe then sends
// checkout.session.async_payment_succeeded (or _failed). Nothing below
// fulfils anything unless payment_status === 'paid'; an unpaid invoice
// session is stamped "payment processing" instead.

const DELAYED_METHODS = new Set(['us_bank_account', 'sepa_debit', 'bacs_debit', 'au_becs_debit', 'acss_debit', 'boleto', 'oxxo', 'konbini']);

export function isPaidSession(session) {
  return session?.payment_status === 'paid';
}

// 'unpaid' on a complete session = a delayed method still settling.
export function isPendingSession(session) {
  return session?.status === 'complete' && session?.payment_status === 'unpaid';
}

function sessionPaymentIntentId(session) {
  return typeof session?.payment_intent === 'string'
    ? session.payment_intent : session?.payment_intent?.id || null;
}

// Best guess at the paid_method value for a Checkout session: 'ach' when
// the only offered method was a bank debit (or the PI used one), else card.
export function paidMethodForSession(session, pi = null) {
  const types = Array.isArray(session?.payment_method_types) ? session.payment_method_types : [];
  const piType = pi?.payment_method_types?.[0] || pi?.charges?.data?.[0]?.payment_method_details?.type || null;
  if (piType && DELAYED_METHODS.has(piType)) return 'ach';
  if (types.length > 0 && types.every((t) => DELAYED_METHODS.has(t))) return 'ach';
  // A complete-but-unpaid session can only be a delayed method: cards
  // settle instantly, so 'unpaid' at completion means the bank debit.
  if (isPendingSession(session) && types.some((t) => DELAYED_METHODS.has(t))) return 'ach';
  return 'card';
}

// Saved-card follow-through for a paid invoice session / PI that asked for
// setup_future_usage. Best-effort; never blocks the payment landing.
async function maybeStoreSavedCard({ creds, workspaceId, metadata, paymentIntentId, customerId }) {
  if (!creds || metadata?.save_card !== '1' || !metadata?.client_id || !paymentIntentId) return null;
  try {
    // A client merged away since the checkout started: the card goes to
    // the client that holds their history now.
    const clientId = await resolveMergedClientId(workspaceId, metadata.client_id);
    return await storeCardFromPaymentIntent({
      creds, workspaceId, clientId, paymentIntentId, customerId,
    });
  } catch (err) {
    console.warn('[fulfillment] saving card failed (payment still landed):', err.message);
    return null;
  }
}

// payment_intent.succeeded safety net + off-session saved-card charges land
// here. Idempotent via markInvoicePaid (UPDATE guarded by status<>'paid').
export async function fulfillInvoicePaymentIntent({ workspaceId, pi, creds = null, method = null }) {
  const invoiceId = pi?.metadata?.invoice_id;
  if (!invoiceId) return 'invoice-not-found';
  let resolved = method || paidMethodForSession(null, pi);
  if (!method && resolved === 'card') {
    const prev = await sql`SELECT payment_processing_method FROM invoices WHERE id = ${invoiceId} AND workspace_id = ${workspaceId}`;
    if (prev.rows[0]?.payment_processing_method) resolved = prev.rows[0].payment_processing_method;
  }
  const result = await markInvoicePaid({
    workspaceId, invoiceId, paymentIntent: pi.id,
    amountCents: pi.amount_received ?? pi.amount,
    method: resolved,
  });
  if (result === 'paid') {
    await maybeStoreSavedCard({
      creds, workspaceId, metadata: pi.metadata, paymentIntentId: pi.id,
      customerId: typeof pi.customer === 'string' ? pi.customer : pi.customer?.id || null,
    });
  }
  return result;
}

// A PAID invoice Checkout session (card now, or ACH that just settled).
// settledAsync = the webhook knows this is async_payment_succeeded; otherwise
// a "payment processing" stamp from the earlier unpaid completion tells us
// the money came by bank debit.
export async function fulfillInvoiceCheckoutSession({ workspaceId, session, creds = null, settledAsync = false }) {
  const invoiceId = session?.metadata?.invoice_id;
  if (!invoiceId) return 'invoice-not-found';
  if (!isPaidSession(session)) return 'not-paid';
  const paymentIntent = sessionPaymentIntentId(session);
  let method = paidMethodForSession(session);
  if (method === 'card') {
    const prev = await sql`SELECT payment_processing_method FROM invoices WHERE id = ${invoiceId} AND workspace_id = ${workspaceId}`;
    if (prev.rows[0]?.payment_processing_method) method = prev.rows[0].payment_processing_method;
    else if (settledAsync) method = 'ach';
  }
  const result = await markInvoicePaid({
    workspaceId, invoiceId, paymentIntent,
    amountCents: session.amount_total,
    method,
    sessionId: session.id || null,
  });
  if (result === 'paid') {
    await maybeStoreSavedCard({
      creds, workspaceId, metadata: session.metadata, paymentIntentId: paymentIntent,
      customerId: typeof session.customer === 'string' ? session.customer : session.customer?.id || null,
    });
  }
  return result;
}

// Delayed method authorised, money not yet settled. Stamp the invoice (it
// stays 'sent'/'overdue'), add an activity line the owner's drawer shows
// as "Payment processing", and tell the owner once. Idempotent: the UPDATE
// only fires while the stamp is empty.
export async function markInvoiceProcessing({ workspaceId, invoiceId, session }) {
  const { rows } = await sql`
    SELECT id, number, client_id, client_name, items, tax_rate, discount, activity, status, payment_processing_at
      FROM invoices WHERE id = ${invoiceId} AND workspace_id = ${workspaceId}
  `;
  const inv = rows[0];
  if (!inv) return 'invoice-not-found';
  if (inv.status === 'paid' || inv.status === 'refunded') return 'already-paid';
  if (inv.payment_processing_at) return 'already-processing';
  const method = paidMethodForSession(session);
  const totals = computeTotals(inv.items || [], inv.tax_rate, inv.discount);
  const amount = Number.isFinite(session?.amount_total) ? session.amount_total / 100 : totals.total;
  const activity = [
    ...(inv.activity || []),
    { ts: new Date().toISOString(), kind: 'payment-processing',
      text: `Bank payment started · ${fmtMoney(amount)} · usually clears within 4 business days` },
  ];
  const upd = await sql`
    UPDATE invoices SET
      payment_processing_at     = NOW(),
      payment_processing_method = ${method},
      stripe_session_id         = COALESCE(${session?.id || null}, stripe_session_id),
      stripe_payment_intent     = COALESCE(${sessionPaymentIntentId(session)}, stripe_payment_intent),
      activity                  = ${JSON.stringify(activity)}::jsonb,
      updated_at                = NOW()
    WHERE id = ${invoiceId} AND workspace_id = ${workspaceId}
      AND status IN ('sent', 'overdue') AND payment_processing_at IS NULL
    RETURNING id
  `;
  if (upd.rows.length === 0) return 'already-processing';

  notifyOwnerSafe({
    workspaceId, type: 'payments',
    payload: {
      title: 'Bank payment on its way',
      body: `${inv.client_name || 'A client'} · ${inv.number} · ${fmtMoney(amount)}. Usually clears within 4 business days.`,
      url: `/finance?invoice=${invoiceId}`,
      tag: `invoice-processing-${invoiceId}`,
    },
  });
  notifyOwnerProcessing({ workspaceId, inv, amount }).catch(() => {});
  return 'processing';
}

async function ownerFor(workspaceId) {
  const { rows } = await sql`
    SELECT w.owner_id, u.email, u.name FROM workspaces w
    LEFT JOIN users u ON u.id = w.owner_id WHERE w.id = ${workspaceId}
  `;
  return rows[0] || null;
}

async function notifyOwnerProcessing({ workspaceId, inv, amount }) {
  try {
    const owner = await ownerFor(workspaceId);
    if (!owner?.email) return;
    const branding = await fetchBranding(workspaceId);
    const greeting = owner.name ? `Hi ${escapeHtml(owner.name.split(/\s+/)[0])},` : 'Hi,';
    await sendEmailToUser({
      userId: owner.owner_id, type: 'invoices', to: owner.email,
      subject: `Bank payment started - ${inv.number} · ${fmtMoney(amount)}`,
      html: emailShell({
        heading: 'A bank payment is on its way',
        branding,
        body: `<p>${greeting}</p>
          <p><strong>${escapeHtml(inv.client_name || 'A client')}</strong> paid invoice <strong>${escapeHtml(inv.number)}</strong> (${fmtMoney(amount)}) by bank debit.</p>
          <p>Bank payments usually clear within 4 business days. The invoice shows as <strong>Payment processing</strong> until then, and it will be marked paid on its own once the money lands. If the debit fails, you and your client both hear about it.</p>`,
        ctaText: 'Open the invoice',
        ctaUrl: `${appUrl()}/finance?invoice=${inv.id}`,
        footer: 'You are getting this because a client started a bank payment on one of your invoices.',
      }),
    });
  } catch (err) {
    console.warn('[fulfillment] owner processing email failed:', err.message);
  }
}

// Recover the raw invoice view token from the Checkout success_url
// (…/invoice/<token>?paid=1) when it still matches the stored hash, so the
// "try again" link in the failure email is the one the client already has.
// Otherwise mint a fresh token (and invalidate the old link).
async function ensurePayLink(inv, session) {
  const m = String(session?.success_url || '').match(/\/invoice\/([A-Za-z0-9_-]{16,})/);
  if (m && inv.view_token_hash) {
    const hash = crypto.createHash('sha256').update(m[1]).digest('hex');
    if (hash === inv.view_token_hash) return `${appUrl()}/invoice/${encodeURIComponent(m[1])}`;
  }
  const raw = generateRawToken(32);
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  await sql`
    UPDATE invoices SET view_token_hash = ${hash}, updated_at = NOW()
     WHERE id = ${inv.id} AND workspace_id = ${inv.workspace_id} AND status IN ('sent', 'overdue')
  `;
  return `${appUrl()}/invoice/${encodeURIComponent(raw)}`;
}

// checkout.session.async_payment_failed for an invoice: the debit bounced.
// Leave the invoice unpaid, clear the processing stamp, note it, tell the
// owner, and email the client a link to pay again. Idempotent per session.
export async function failInvoiceAsyncPayment({ workspaceId, session }) {
  const invoiceId = session?.metadata?.invoice_id;
  if (!invoiceId) return 'invoice-not-found';
  const { rows } = await sql`
    SELECT * FROM invoices WHERE id = ${invoiceId} AND workspace_id = ${workspaceId}
  `;
  const inv = rows[0];
  if (!inv) return 'invoice-not-found';
  if (inv.status === 'paid' || inv.status === 'refunded') return 'already-paid';
  const already = (inv.activity || []).some((a) => a.kind === 'payment-failed' && a.sessionId === session.id);
  if (already) return 'already-recorded';
  const totals = computeTotals(inv.items || [], inv.tax_rate, inv.discount);
  const amount = Number.isFinite(session?.amount_total) ? session.amount_total / 100 : totals.total;
  const activity = [
    ...(inv.activity || []),
    { ts: new Date().toISOString(), kind: 'payment-failed', sessionId: session.id || null,
      text: `Bank payment failed · ${fmtMoney(amount)} · the client was asked to pay again` },
  ];
  const upd = await sql`
    UPDATE invoices SET
      payment_processing_at     = NULL,
      payment_processing_method = NULL,
      activity                  = ${JSON.stringify(activity)}::jsonb,
      updated_at                = NOW()
    WHERE id = ${invoiceId} AND workspace_id = ${workspaceId} AND status IN ('sent', 'overdue')
    RETURNING id
  `;
  if (upd.rows.length === 0) return 'already-paid';

  notifyOwnerSafe({
    workspaceId, type: 'payments',
    payload: {
      title: 'Bank payment failed',
      body: `${inv.client_name || 'A client'} · ${inv.number} · ${fmtMoney(amount)}. We asked them to pay again.`,
      url: `/finance?invoice=${invoiceId}`,
      tag: `invoice-failed-${invoiceId}`,
    },
  });
  try {
    const branding = await fetchBranding(workspaceId);
    const business = branding.businessName || 'the business';
    const owner = await ownerFor(workspaceId);
    if (owner?.email) {
      await sendEmailToUser({
        userId: owner.owner_id, type: 'invoices', to: owner.email,
        subject: `Bank payment failed - ${inv.number} · ${fmtMoney(amount)}`,
        html: emailShell({
          heading: 'A bank payment did not go through',
          branding,
          body: `<p>${owner.name ? `Hi ${escapeHtml(owner.name.split(/\s+/)[0])},` : 'Hi,'}</p>
            <p>The bank debit <strong>${escapeHtml(inv.client_name || 'your client')}</strong> started for invoice <strong>${escapeHtml(inv.number)}</strong> (${fmtMoney(amount)}) was returned by their bank. The invoice is still open.</p>
            <p>We have emailed them a link to pay again. No action is needed from you unless they get in touch.</p>`,
          ctaText: 'Open the invoice',
          ctaUrl: `${appUrl()}/finance?invoice=${inv.id}`,
          footer: 'You are getting this because a bank payment on one of your invoices failed.',
        }),
      });
    }
    if (inv.client_email) {
      const payUrl = await ensurePayLink(inv, session);
      const html = emailShell({
        heading: 'Your bank payment did not go through',
        branding,
        body: `<p>Hi ${escapeHtml((inv.client_name || '').split(/\s+/)[0] || 'there')},</p>
          <p>The bank payment of <strong>${fmtMoney(amount)}</strong> for invoice <strong>${escapeHtml(inv.number)}</strong> from <strong>${escapeHtml(business)}</strong> was returned by your bank, so the invoice is still unpaid.</p>
          <p>Nothing was taken from your account. You can try again with the same bank account or pay by card using the button below.</p>`,
        ctaText: 'Pay this invoice',
        ctaUrl: payUrl,
        footer: `Questions about this invoice? Reply to this email to reach ${escapeHtml(business)}.`,
      });
      const common = { type: 'invoices', subject: `Payment failed for invoice ${inv.number} - please try again`, html, replyTo: branding.replyTo };
      if (inv.client_id) await sendEmailToClient({ clientId: inv.client_id, to: inv.client_email, ...common });
      else await sendEmailToClientByAddress({ workspaceId, email: inv.client_email, ...common });
    }
  } catch (err) {
    console.warn('[fulfillment] async-failed notifications failed:', err.message);
    reportError(err, { extra: { invoiceId, workspaceId } });
  }
  return 'failed-recorded';
}

// Booking deposit from a paid session (metadata.invoice_id 'bookdep_<id>',
// or the legacy forward pointer bookings.deposit_payment_intent = session
// id). Idempotent: only applies while deposit_paid_at is empty.
async function fulfillDepositSession({ workspaceId, session, creds = null }) {
  const invoiceId = session?.metadata?.invoice_id;
  const paymentIntent = sessionPaymentIntentId(session);
  let bookingId = invoiceId && String(invoiceId).startsWith('bookdep_') ? invoiceId.slice('bookdep_'.length) : null;
  if (!bookingId && session?.id) {
    const { rows } = await sql`
      SELECT id FROM bookings WHERE workspace_id = ${workspaceId} AND deposit_payment_intent = ${session.id} LIMIT 1
    `;
    bookingId = rows[0]?.id || null;
  }
  if (!bookingId) return { ignored: 'no booking for deposit session' };
  const dep = await sql`
    UPDATE bookings SET
      deposit_paid = deposit_required,
      deposit_paid_at = NOW(),
      deposit_payment_intent = ${paymentIntent},
      updated_at = NOW()
    WHERE id = ${bookingId} AND workspace_id = ${workspaceId}
      AND deposit_paid_at IS NULL
    RETURNING id
  `;
  if (dep.rows.length === 0) return { ignored: 'deposit already recorded' };
  // Card on file from the deposit checkout (cancellation policy): the
  // booking page asks Stripe to keep the card when the service has a
  // late-cancel or no-show fee, so those fees can be charged later.
  await maybeStoreSavedCard({
    creds, workspaceId, metadata: session.metadata, paymentIntentId: paymentIntent,
    customerId: typeof session.customer === 'string' ? session.customer : session.customer?.id || null,
  });
  notifyOwnerSafe({
    workspaceId, type: 'bookings',
    payload: { title: 'Deposit paid', body: `Booking deposit for ${String(bookingId).slice(0, 8)} just came in.`,
      url: '/calendar', tag: `deposit-${bookingId}` },
  });
  return { applied: 'booking-deposit', bookingId };
}

// One-time program purchase. price_cents on the enrollment is what the
// buyer actually paid in this checkout (session.amount_total: after any
// coupon, including an add-on package bought with it), so refunds and the
// revenue totals use real money. A package that came with the purchase
// (included, or the add-on line) is granted once per session and points
// back at the enrollment; a full refund of the purchase cancels it.
async function fulfillProgramSession({ workspaceId, session }) {
  const md = session.metadata || {};
  const programId = md.program_id;
  // Merged away since the checkout started: enroll the kept client.
  const clientId = await resolveMergedClientId(workspaceId, md.client_id);
  if (!programId || !clientId) return { ignored: 'program metadata incomplete' };
  const prog = (await sql`SELECT id, title, billing, price_cents, access_days FROM programs WHERE id = ${programId} AND workspace_id = ${workspaceId}`).rows[0];
  const cli = (await sql`SELECT id, name, email FROM clients WHERE id = ${clientId} AND workspace_id = ${workspaceId}`).rows[0];
  if (!prog || !cli) return { ignored: 'program or client not found' };
  const paidCents = Number.isFinite(session.amount_total) ? Math.max(0, Math.round(session.amount_total)) : Number(prog.price_cents || 0);
  // What the code took off. Normally the provider's own figure; when an
  // add-on package was in the same checkout the code was taken off the
  // program line by us instead (api/programs/checkout.js) and the amount
  // travels in metadata.
  const providerDiscount = Math.max(0, Math.round(Number(session.total_details?.amount_discount || 0)));
  const discountCents = providerDiscount || Math.max(0, Math.round(Number(md.coupon_discount_cents) || 0));
  let enrollmentId = (await sql`SELECT id FROM program_enrollments WHERE stripe_session_id = ${session.id}`).rows[0]?.id || null;
  const duplicate = !!enrollmentId;
  if (!enrollmentId) {
    const cohortId = isUuidLike(md.cohort_id)
      ? (await sql`SELECT id FROM program_cohorts WHERE id = ${md.cohort_id} AND program_id = ${programId} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`).rows[0]?.id || null
      : null;
    const couponId = isUuidLike(md.coupon_id)
      ? (await sql`SELECT id FROM program_coupons WHERE id = ${md.coupon_id} AND workspace_id = ${workspaceId}`).rows[0]?.id || null
      : null;
    // The PaymentIntent lets a Dashboard refund (charge.refunded) find and
    // close this enrollment later.
    const g = await grantEnrollment({
      programId, workspaceId, clientId, source: 'purchase', billing: 'one_time', priceCents: paidCents,
      stripeSessionId: session.id, stripePaymentIntent: sessionPaymentIntentId(session), expiresAt: expiryFor(prog),
      cohortId, commerce: { couponId, discountCents },
    });
    enrollmentId = g.id || (await sql`SELECT id FROM program_enrollments WHERE stripe_session_id = ${session.id}`).rows[0]?.id || null;
    if (couponId) {
      await sql`INSERT INTO program_coupon_redemptions (workspace_id, coupon_id, program_id, client_id, ref, discount_cents)
                VALUES (${workspaceId}, ${couponId}, ${programId}, ${clientId}, ${session.id}, ${discountCents})
                ON CONFLICT (coupon_id, ref) DO NOTHING`;
    }
  }
  // The buyer is a member now (and the code's use is recorded), so the
  // place that was held for them while they paid is no longer needed.
  // After the writes above on purpose: there is no moment when the place
  // counts as free. A failure here only leaves the hold to run out.
  if (md.cohort_id || md.coupon_id) {
    await releaseProgramHolds({ workspaceId, metadata: md, clientIds: [clientId] })
      .catch((e) => console.warn('[programs] hold release failed:', e?.message));
  }
  // Bundled package: idempotent on the session id, so a retry after a
  // half-finished first delivery still grants it, and never twice.
  let bundle = null;
  if (enrollmentId && isUuidLike(md.bundle_package_id) && (md.bundle_mode === 'included' || (md.bundle_mode === 'addon' && md.addon === '1'))) {
    const { grantBundlePackage } = await import('./programCommerce.js');
    const pkgPrice = (await sql`SELECT price FROM packages WHERE id = ${md.bundle_package_id} AND workspace_id = ${workspaceId}`).rows[0]?.price;
    bundle = await grantBundlePackage({
      workspaceId, clientId, packageId: md.bundle_package_id, sessionId: session.id, enrollmentId,
      priceCents: md.bundle_mode === 'addon' ? Math.round(Number(pkgPrice || 0) * 100) : 0,
    });
  }
  if (duplicate) return { applied: 'program-purchase', duplicate: true, bundleGranted: !!bundle?.granted };
  notifyOwnerSafe({
    workspaceId, type: 'payments',
    payload: { title: 'Program sold', body: `${cli.name || cli.email || 'A client'} bought ${prog.title}${bundle?.granted ? ` with ${bundle.name}` : ''} · ${fmtMoney(paidCents / 100)}${discountCents ? ' (code used)' : ''}`,
      url: '/programs', tag: `program-${session.id}` },
  });
  return { applied: 'program-purchase', bundleGranted: !!bundle?.granted };
}

const isUuidLike = (s) => /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(s || ''));

async function fulfillPackageSession({ workspaceId, session }) {
  const packageId = session.metadata?.package_id;
  // Merged away since the checkout started: the package goes to the kept
  // client (the stripe_session_id unique index still makes it exactly once).
  const clientId  = await resolveMergedClientId(workspaceId, session.metadata?.client_id);
  if (!packageId || !clientId) return { ignored: 'package metadata incomplete' };
  // The client row is gone (deleted, not merged) or belongs to another
  // business: never insert against it (a foreign key error would make the
  // provider retry forever). Tell the owner so the payment is not silent.
  const owner = (await sql`SELECT id FROM clients WHERE id = ${clientId} AND workspace_id = ${workspaceId}`).rows[0];
  if (!owner) {
    notifyOwnerSafe({
      workspaceId, type: 'payments',
      payload: { title: 'Package paid, client not found', body: 'A package was paid for, but that client is no longer in your list. Check your payments and add the package by hand.',
        url: '/clients', tag: `package-noclient-${session.id}` },
    });
    return { ignored: 'package client not found' };
  }
  const dup = await sql`
    SELECT id FROM client_packages WHERE workspace_id = ${workspaceId} AND stripe_session_id = ${session.id} LIMIT 1
  `;
  if (dup.rows.length > 0) return { ignored: 'package already provisioned' };
  const pkg = await sql`
    SELECT id, name, service_ids, session_count, price, expiry_days FROM packages
     WHERE id = ${packageId} AND workspace_id = ${workspaceId}
  `;
  if (pkg.rows.length === 0) return { ignored: 'package not found' };
  const p = pkg.rows[0];
  const credits = Math.max(1, Number(p.session_count) || 1);
  const priceCharged = Number.isFinite(session.amount_total) ? session.amount_total / 100 : Number(p.price || 0);
  const expiresAt = p.expiry_days ? new Date(Date.now() + Number(p.expiry_days) * 86400 * 1000) : null;
  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent : session.payment_intent?.id || null;
  try {
    await sql`
      INSERT INTO client_packages (
        workspace_id, client_id, package_id, name, service_ids,
        credits_total, credits_remaining, price, expires_at, status,
        stripe_session_id, stripe_payment_intent
      ) VALUES (
        ${workspaceId}, ${clientId}, ${p.id}, ${p.name}, ${p.service_ids || []},
        ${credits}, ${credits}, ${priceCharged}, ${expiresAt}, 'active',
        ${session.id}, ${paymentIntentId}
      )
    `;
  } catch (err) {
    // Two deliveries of the same session racing past the SELECT above:
    // the unique index on stripe_session_id makes the loser a no-op
    // instead of a 500 that Stripe would keep retrying.
    if (err?.code === '23505') return { ignored: 'package already provisioned' };
    throw err;
  }
  notifyOwnerSafe({
    workspaceId, type: 'payments',
    payload: { title: 'Package sold 🎟️', body: `${p.name} (${credits} sessions) - $${priceCharged.toFixed(0)}`,
      url: '/clients', tag: `package-${session.id}` },
  });
  // The buyer's confirmation + receipt. Runs only on the INSERT that
  // provisioned the bundle, so a replayed webhook never sends a second one.
  try {
    await sendPackagePurchaseEmail({ workspaceId, clientId, pkg: p, credits, priceCharged, expiresAt });
  } catch (mailErr) {
    console.error('[fulfillment] package confirmation email failed:', mailErr.message);
  }
  return { applied: 'package-provisioned' };
}

function fmtLongDate(d) {
  return new Date(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

// "Your package is ready": what they bought, what it cost, when it runs
// out and how to use it (the booking page, and the client portal where the
// credits show). Clients without a portal account yet get the claim link
// the other client emails use.
async function sendPackagePurchaseEmail({ workspaceId, clientId, pkg, credits, priceCharged, expiresAt }) {
  const cli = (await sql`SELECT id, name, email, user_id FROM clients WHERE id = ${clientId} AND workspace_id = ${workspaceId}`).rows[0];
  if (!cli?.email) return;
  const branding = await fetchBranding(workspaceId);
  const business = branding.businessName || 'the business';
  const base = appUrl();
  const bookUrl = branding.slug ? `${base}/book/${encodeURIComponent(branding.slug)}` : base;
  const hasPortal = !!cli.user_id;
  const portalUrl = hasPortal ? `${base}/me` : `${base}/signup?mode=client&email=${encodeURIComponent(cli.email)}`;
  const first = (cli.name || '').split(/\s+/)[0] || 'there';
  const sessionsLabel = `${credits} session${credits === 1 ? '' : 's'}`;
  const html = emailShell({
    heading: `Your ${pkg.name} is ready`,
    branding,
    body: `<p>Hi ${escapeHtml(first)},</p>
      <p>Thanks for your purchase from <strong>${escapeHtml(business)}</strong>. Your sessions are ready to book.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0;border-collapse:collapse;font-size:14px;line-height:1.55;">
        <tr><td style="padding:6px 16px 6px 0;color:#85827B;">Package</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(pkg.name)}</td></tr>
        <tr><td style="padding:6px 16px 6px 0;color:#85827B;">Sessions included</td><td style="padding:6px 0;font-weight:600;">${sessionsLabel}</td></tr>
        <tr><td style="padding:6px 16px 6px 0;color:#85827B;">Paid</td><td style="padding:6px 0;font-weight:600;">${fmtMoney(priceCharged)}</td></tr>
        <tr><td style="padding:6px 16px 6px 0;color:#85827B;">Use by</td><td style="padding:6px 0;font-weight:600;">${expiresAt ? escapeHtml(fmtLongDate(expiresAt)) : 'No expiry'}</td></tr>
      </table>
      <p><strong>How to book:</strong> open the booking page at <a href="${escapeHtml(bookUrl)}" style="color:#2E3168;">${escapeHtml(bookUrl)}</a> and pick a time. Sign in to your client portal first and a session is taken from this package instead of being charged.</p>
      <p>${hasPortal
        ? `Your remaining sessions are always in your portal at <a href="${escapeHtml(portalUrl)}" style="color:#2E3168;">${escapeHtml(portalUrl)}</a>.`
        : `<a href="${escapeHtml(portalUrl)}" style="color:#2E3168;">Claim your portal account</a> to see your remaining sessions, book with them and keep every receipt from ${escapeHtml(business)} in one place.`}</p>
      <p>This email is your receipt.</p>`,
    ctaText: 'Book a session',
    ctaUrl: bookUrl,
    footer: `Questions about your package? Reply to this email to reach ${escapeHtml(business)}.`,
  });
  await sendEmailToClient({
    clientId: cli.id, type: 'receipts', to: cli.email,
    subject: `Receipt: ${pkg.name} · ${fmtMoney(priceCharged)}`,
    html, replyTo: branding.replyTo,
  });
}

// The one dispatcher both webhooks call for a mode='payment' Checkout
// session, on checkout.session.completed AND on
// checkout.session.async_payment_succeeded. Nothing is fulfilled unless the
// session is paid; an unpaid invoice session becomes "payment processing".
// Every branch is idempotent, so the paired delivery (completed with
// payment_status 'paid' plus a later async event, or a Stripe retry) is a
// no-op the second time.
export async function fulfillCheckoutSession({ workspaceId, session, creds = null, settledAsync = false, countGiftCardEmail = false }) {
  if (!session || session.mode !== 'payment') return { ignored: `mode=${session?.mode || 'unknown'}` };
  const purpose = session.metadata?.purpose || null;
  const invoiceId = session.metadata?.invoice_id || null;
  const isDeposit = (invoiceId && String(invoiceId).startsWith('bookdep_')) || (!invoiceId && !purpose);

  // A program bought with a 100% coupon completes with nothing to pay.
  const freeProgram = purpose === 'program' && session.payment_status === 'no_payment_required';
  if (!isPaidSession(session) && !freeProgram) {
    if (invoiceId && !isDeposit && !purpose) {
      const r = await markInvoiceProcessing({ workspaceId, invoiceId, session });
      return { applied: 'invoice-processing', result: r };
    }
    // A program paid by bank debit: the buyer finished the checkout and
    // the money takes days. Their seat (or their use of a code) stays
    // held until it settles or bounces.
    if (purpose === 'program' && isPendingSession(session)) {
      await keepProgramHolds({ workspaceId, metadata: session.metadata })
        .catch((e) => console.warn('[programs] hold extension failed:', e?.message));
    }
    return { ignored: `payment_status=${session.payment_status || 'unknown'} - awaiting settlement` };
  }

  if (purpose === 'gift_card') return issueGiftCardFromSession({ workspaceId, session, countEmail: countGiftCardEmail });
  if (purpose === 'program')   return fulfillProgramSession({ workspaceId, session });
  if (purpose === 'package')   return fulfillPackageSession({ workspaceId, session });
  if (isDeposit) {
    const r = await fulfillDepositSession({ workspaceId, session, creds });
    if (!invoiceId && r.ignored === 'no booking for deposit session') return { ignored: 'no metadata' };
    return r;
  }
  const result = await fulfillInvoiceCheckoutSession({ workspaceId, session, creds, settledAsync });
  return { applied: 'invoice-paid', result };
}

// charge.refunded for a purchase that has no invoice row: a gift card or a
// package bought from the public booking page and refunded from the
// payment dashboard (or by a dispute). Without this the recipient keeps
// spending a card the owner already gave the money back for, and the
// client keeps booking on refunded credits. Shared by both webhooks.
//
// charge.amount_refunded is CUMULATIVE cents, so every branch is
// idempotent on an exact re-delivery and only applies the new delta on a
// second partial refund. Returns { applied } or { ignored } for the
// webhook's response body.
export async function syncRefundToPurchases({ workspaceId, charge }) {
  const pi = typeof charge?.payment_intent === 'string'
    ? charge.payment_intent : charge?.payment_intent?.id || null;
  if (!pi) return { ignored: 'no payment_intent on charge' };
  const refundedCents = Math.max(0, Math.round(Number(charge.amount_refunded || 0)));
  const chargedCents  = Math.max(0, Math.round(Number(charge.amount || 0)));
  const fully = chargedCents > 0 && refundedCents >= chargedCents;

  // Gift card: take the newly refunded cents off the balance (or out of
  // the hold an in-app refund put on it while the processor call was in
  // flight, so they are not taken twice); a full refund, or one that
  // leaves nothing on the card, voids it so findActiveByCode never matches.
  const card = (await sql`
    SELECT id, balance_cents, refunded_cents, status, code_last4, original_amount_cents, sender_email, sender_name
      FROM gift_cards
     WHERE workspace_id = ${workspaceId} AND stripe_payment_intent = ${pi}
     LIMIT 1
  `).rows[0];
  if (card) {
    const already = Number(card.refunded_cents || 0);
    if (refundedCents <= already) return { ignored: 'refund already recorded' };
    const delta = refundedCents - already;
    // Every RHS reference to balance_cents / refund_hold_cents is the
    // pre-update value, so the status flip and the new balance agree.
    const upd = await sql`
      UPDATE gift_cards SET
        balance_cents     = CASE WHEN ${fully} THEN 0 ELSE GREATEST(0, balance_cents - GREATEST(0, ${delta} - refund_hold_cents)) END,
        refund_hold_cents = GREATEST(0, refund_hold_cents - ${delta}),
        refund_hold_at    = CASE WHEN refund_hold_cents - ${delta} <= 0 THEN NULL ELSE refund_hold_at END,
        refunded_cents    = ${refundedCents},
        status            = CASE WHEN ${fully} OR balance_cents - GREATEST(0, ${delta} - refund_hold_cents) <= 0 THEN 'voided' ELSE status END,
        updated_at        = NOW()
      WHERE id = ${card.id} AND workspace_id = ${workspaceId}
        AND refunded_cents = ${already}
      RETURNING balance_cents, status
    `;
    if (upd.rows.length === 0) return { ignored: 'refund already recorded' };
    const left = Number(upd.rows[0].balance_cents);
    const voided = upd.rows[0].status === 'voided';
    notifyOwnerSafe({
      workspaceId, type: 'payments',
      payload: {
        title: fully ? 'Gift card refunded' : 'Gift card partly refunded',
        body: `Card …${card.code_last4}: ${fmtMoney(delta / 100)} refunded${fully || voided ? '; the card is now void.' : `; ${fmtMoney(left / 100)} left on it.`}`,
        url: '/finance?section=giftcards',
        tag: `gc-refund-${card.id}`,
      },
    });
    // The buyer paid, so the buyer hears about the refund. Only on the
    // write that applied, so the provider's echo of an in-app refund (same
    // cumulative amount, returned above) never sends a second email.
    if (card.sender_email) {
      await notifyPurchaseRefunded({
        workspaceId, kind: 'gift_card', label: `gift card ending ${card.code_last4}`,
        amountCents: delta, remainingCents: Math.max(0, Number(card.original_amount_cents || 0) - refundedCents), fully, voided,
        to: card.sender_email, name: card.sender_name,
      });
    }
    return { applied: 'gift-card-refund-synced', fully, voided, balanceCents: left };
  }

  // Package: a full refund cancels the bundle. A partial refund is left
  // to the owner (they can trim credits from the client's page); the
  // push tells them it happened.
  // refunded_cents is the cumulative amount recorded so far: a re-delivery
  // (or the provider's echo of a refund made in Ivy) compares equal and is
  // a no-op; a second partial refund applies only its delta.
  const cp = (await sql`
    SELECT id, name, client_id, status, credits_remaining, refunded_cents, price
      FROM client_packages
     WHERE workspace_id = ${workspaceId} AND stripe_payment_intent = ${pi}
     LIMIT 1
  `).rows[0];
  if (cp) {
    const already = Number(cp.refunded_cents || 0);
    if (refundedCents <= already) return { ignored: 'refund already recorded' };
    const delta = refundedCents - already;
    const upd = await sql`
      UPDATE client_packages SET
        refunded_cents    = ${refundedCents},
        status            = CASE WHEN ${fully} THEN 'cancelled' ELSE status END,
        credits_remaining = CASE WHEN ${fully} THEN 0 ELSE credits_remaining END,
        updated_at        = NOW()
       WHERE id = ${cp.id} AND workspace_id = ${workspaceId} AND refunded_cents = ${already}
       RETURNING id
    `;
    if (upd.rows.length === 0) return { ignored: 'refund already recorded' };
    const n = Number(cp.credits_remaining || 0);
    const paidCents = Math.round(Number(cp.price || 0) * 100);
    notifyOwnerSafe({
      workspaceId, type: 'payments',
      payload: fully
        ? { title: 'Package refunded',
            body: `${cp.name} was refunded in full; its ${n} remaining session${n === 1 ? '' : 's'} were cancelled.`,
            url: `/clients?id=${encodeURIComponent(cp.client_id)}`, tag: `pkg-refund-${cp.id}` }
        : { title: 'Package partly refunded',
            body: `${cp.name}: ${fmtMoney(delta / 100)} refunded. Adjust the client's remaining sessions if needed.`,
            url: `/clients?id=${encodeURIComponent(cp.client_id)}`, tag: `pkg-refund-${cp.id}` },
    });
    const buyer = await clientContact({ workspaceId, clientId: cp.client_id }).catch(() => null);
    if (buyer?.email) {
      await notifyPurchaseRefunded({
        workspaceId, kind: 'package', label: cp.name, amountCents: delta,
        remainingCents: Math.max(0, paidCents - refundedCents), fully,
        clientId: buyer.id, to: buyer.email, name: buyer.name,
      });
    }
    return fully ? { applied: 'package-refund-synced', fully: true } : { applied: 'package-refund-noted', fully: false };
  }
  // Booking deposit refunded from the payment dashboard (or the echo of
  // a refund Ivy made): record it so the deposit is never refunded twice
  // and the booking shows what went back. amount_refunded is cumulative,
  // so the "less than" guard makes a re-delivery, or the echo of a refund
  // Ivy already recorded, a no-op.
  const dep = await sql`
    UPDATE bookings SET
      deposit_refunded_amount = LEAST(deposit_paid, ${refundedCents / 100}),
      deposit_refunded_at = COALESCE(deposit_refunded_at, NOW()),
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId} AND deposit_payment_intent = ${pi}
      AND deposit_paid_at IS NOT NULL
      AND ROUND(COALESCE(deposit_refunded_amount, 0) * 100) < ${refundedCents}
    RETURNING id
  `.catch(() => ({ rows: [] }));
  if (dep.rows.length > 0) return { applied: 'deposit-refund-synced' };
  return { ignored: 'no purchase for payment_intent' };
}
