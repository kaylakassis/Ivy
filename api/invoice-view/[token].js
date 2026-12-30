// /api/invoice-view/:token  (public, no auth)
//   GET   → public invoice payload. Open (sent / overdue) invoices can be
//           paid; void, paid and refunded ones come back read only with
//           closed: true so the page can say where they stand.
//   POST  → "I've paid" claim. Doesn't settle the invoice; the live pay
//           flow is /api/invoice-pay/[token] (Stripe/Square/PayPal). This
//           records "client says paid" + notifies the owner, the same way
//           /api/invoice-pay/claim does for Zelle / Venmo / Cash App.
//
// Token is sha256-hashed before lookup.
import { sql } from '../_lib/db.js';
import { invoiceBusinessMeta } from '../_lib/branding.js';
import { readBody } from '../_lib/body.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { serializeInvoicePublic, fetchEnabledManualMethods, fetchFinanceSettings } from '../_lib/finance.js';
import { recordPaymentClaim } from '../_lib/paymentClaims.js';
import { reconcileStripeInvoice } from '../_lib/invoicePayments.js';
import { savedCardRowForInvoice, describeSavedCard } from '../_lib/savedCards.js';
import { savedCardPayerProof } from '../_lib/invoicePayer.js';
import { methodNotAllowed, notFound, ok, serverError } from '../_lib/json.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import crypto from 'node:crypto';

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

async function fetchByToken(rawToken, { includeClosed = false } = {}) {
  if (typeof rawToken !== 'string' || rawToken.length < 16) return null;
  const tokenHash = hashToken(rawToken);
  const { rows } = await sql`
    SELECT * FROM invoices
    WHERE view_token_hash = ${tokenHash}
      AND (status IN ('sent', 'overdue')
           OR (${includeClosed} AND status IN ('paid', 'refunded', 'voided')))
    LIMIT 1
  `;
  return rows[0] || null;
}

// A link to an invoice that is void, paid or refunded shows where it
// stands, read only: "This invoice was voided", "Refunded in full on ...
// Nothing owed." No pay buttons, no ways to pay, no saved card.
async function closedInvoicePayload(inv) {
  const business = await loadBusinessMeta(inv.workspace_id);
  const pub = serializeInvoicePublic(inv, { business, paymentEnabled: false, manualMethods: [] });
  return { ...pub, closed: true };
}

// Name, logo and the owner's invoice design (font, layout, color, footer,
// contact lines) so the client sees the invoice exactly as the owner
// previewed it. api/_lib/branding.js owns the shape.
const loadBusinessMeta = (workspaceId) => invoiceBusinessMeta(workspaceId);

// Returns true when this workspace has Stripe wired up enough to accept a
// card payment from a public invoice viewer (secret + webhook secret both
// stored). Without webhook signing, paid invoices wouldn't auto-mark, so
// we hide the Pay button.
export async function isPaymentReady(workspaceId) {
  // Provider-aware: the public Pay button must show whenever the
  // workspace's ACTIVE processor can both take a payment AND auto-mark the
  // invoice paid via its webhook. Previously this only checked Stripe, so
  // Square/PayPal workspaces could send invoices their clients couldn't
  // pay online (even though /api/invoice-pay is fully provider-aware).
  const { rows } = await sql`
    SELECT payment_provider,
           stripe_connect_user_id, stripe_secret_encrypted, stripe_webhook_secret_encrypted,
           square_merchant_id, square_credentials_encrypted,
           paypal_merchant_id, paypal_payments_enabled
      FROM finance_settings WHERE workspace_id = ${workspaceId} LIMIT 1
  `;
  if (rows.length === 0) return false;
  const fs = rows[0];
  switch (fs.payment_provider || 'stripe') {
    case 'square':
      return !!(fs.square_merchant_id && fs.square_credentials_encrypted);
    case 'paypal':
      // Hide the Pay button only when PayPal explicitly reports the merchant
      // can't receive payments yet (payments_enabled === false). NULL (legacy
      // connections before this flag) is treated as receivable to avoid
      // hiding the button for already-working merchants.
      return !!fs.paypal_merchant_id && fs.paypal_payments_enabled !== false;
    case 'stripe':
    default:
      // Account-Links acct (auto-mark via platform webhook) OR legacy
      // Standard secret + per-workspace webhook secret.
      return !!(fs.stripe_connect_user_id
        || (fs.stripe_secret_encrypted && fs.stripe_webhook_secret_encrypted));
  }
}

export default async function handler(req, res) {
  try { await ensureSchemaApplied(); } catch { /* tolerate */ }
  if (req.method === 'GET')  return getInvoice(req, res);
  if (req.method === 'POST') return submitMarkPaid(req, res);
  return methodNotAllowed(res, ['GET', 'POST']);
}

async function getInvoice(req, res) {
  try {
    const ip = getClientIp(req);
    const blocked = await enforce(req, res, [
      { key: `invview-get:ip:${ip}`, max: 30, windowSeconds: 60 * 60 },
    ]);
    if (blocked) return;

    const token = (req.query.token || '').toString();
    const inv = await fetchByToken(token, { includeClosed: true });
    if (!inv) return notFound(res, 'This invoice link is invalid, has expired, or was already paid.');
    if (inv.status === 'paid' || inv.status === 'refunded' || inv.status === 'voided') {
      return ok(res, { invoice: await closedInvoicePayload(inv) });
    }

    // Self-heal: if this still-unpaid invoice has a completed Stripe
    // checkout session, mark it paid now rather than waiting on a webhook
    // that may never have been configured. Bounded (only invoices carrying
    // a cs_ session); no-op otherwise.
    if (await reconcileStripeInvoice(inv)) {
      return notFound(res, 'This invoice was already paid - thank you!');
    }

    // Append a 'viewed' activity once per day (best-effort).
    const activity = inv.activity || [];
    const last = activity[activity.length - 1];
    const lastIsViewToday = last && last.kind === 'viewed' &&
      (Date.now() - new Date(last.ts).getTime()) < 24 * 60 * 60 * 1000;
    if (!lastIsViewToday) {
      const next = [...activity, {
        ts: new Date().toISOString(),
        kind: 'viewed',
        text: `${inv.client_name || 'Recipient'} opened the invoice`,
      }];
      await sql`UPDATE invoices SET activity = ${JSON.stringify(next)}::jsonb WHERE id = ${inv.id}`;
    }

    const [business, paymentEnabled, manualMethods, savedCardMeta, payerProof] = await Promise.all([
      loadBusinessMeta(inv.workspace_id),
      isPaymentReady(inv.workspace_id),
      fetchEnabledManualMethods(inv.workspace_id),
      savedCardMetaFor(inv),
      // The saved card is shown only to the client it belongs to, not to
      // everyone holding the link (api/_lib/invoicePayer.js).
      savedCardPayerProof(req, inv, hashToken(token)),
    ]);
    // Re-read the processing stamp: the self-heal above may have just set it
    // for an ACH session that completed while the client was away.
    const fresh = await sql`SELECT payment_processing_at, payment_processing_method FROM invoices WHERE id = ${inv.id}`;
    const invWithState = { ...inv, ...(fresh.rows[0] || {}) };
    return ok(res, {
      invoice: serializeInvoicePublic(invWithState, {
        business, manualMethods,
        paymentEnabled: paymentEnabled && !invWithState.payment_processing_at,
        savedCard: paymentEnabled && payerProof ? savedCardMeta.savedCard : null,
        canSaveCard: paymentEnabled && savedCardMeta.canSaveCard,
      }),
    });
  } catch (err) {
    return serverError(res, err);
  }
}

// Saved-card facts for the public pay page. Stripe only: the card lives on
// the issuing workspace's connected account and is looked up through the
// invoice's own client row in the invoice's own workspace, so another
// business's card can never surface here. Display fragments only.
async function savedCardMetaFor(inv) {
  const none = { savedCard: null, canSaveCard: false };
  try {
    const fs = await fetchFinanceSettings(inv.workspace_id);
    if ((fs?.paymentProvider || 'stripe') !== 'stripe') return none;
    const client = await savedCardRowForInvoice(inv);
    if (!client) return none;
    return {
      savedCard: describeSavedCard(client),
      canSaveCard: !!client.email,
    };
  } catch {
    return none;
  }
}

async function submitMarkPaid(req, res) {
  try {
    const ip = getClientIp(req);
    const blocked = await enforce(req, res, [
      { key: `invview-post:ip:${ip}`, max: 10, windowSeconds: 60 * 60 },
    ]);
    if (blocked) return;

    const token = (req.query.token || '').toString();
    const inv = await fetchByToken(token);
    if (!inv) return notFound(res, 'This invoice link is invalid or has expired.');

    const body = await readBody(req);
    // Legacy soft "I've paid" - same path as /api/invoice-pay/claim so the
    // owner is notified and sees the banner either way.
    const result = await recordPaymentClaim({ inv, method: body.method || 'other', note: body.note });
    if (!result) return notFound(res, 'This invoice was already paid - thank you!');
    return ok(res, { ok: true, claimedAt: result.claimedAt, method: result.method });
  } catch (err) {
    return serverError(res, err);
  }
}
