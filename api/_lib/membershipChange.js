// Changing the plan a member is on.
//
// A membership is a standing permission to charge the member's card. The
// member gave it for ONE price on ONE billing period. The business may
// move a member to a plan that costs the same or less on the same billing
// period: that can only lower what the card is charged. Anything that
// could charge the card more (a higher price, or a different billing
// period, which bills the new amount straight away) is the member's
// decision: the business asks, the member gets an email with a link, and
// nothing changes on the card until they agree there.
import crypto from 'node:crypto';
import { sql } from './db.js';
import { loadStripeCreds } from './stripeCreds.js';
import { fetchSubscription, updateSubscriptionPrice } from './stripe.js';
import { fetchBranding } from './branding.js';
import { sendEmailToClient, emailShell } from './email.js';
import { appUrl, generateRawToken } from './tokens.js';

// How long the emailed link can be used.
export const PLAN_CHANGE_DAYS = 14;

const PER = { week: 'week', month: 'month', quarter: '3 months', year: 'year' };
export function planPriceLabel(priceCents, interval) {
  const amount = '$' + (Number(priceCents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${amount} every ${PER[interval] || interval || 'period'}`;
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const hashPlanChangeToken = (raw) => crypto.createHash('sha256').update(String(raw)).digest('hex');

// Could this change charge the member's card more than they agreed to?
export function planChangeNeedsMember(current, tier) {
  if (String(tier.interval) !== String(current.interval)) return true;
  return Number(tier.price_cents) > Number(current.price_cents);
}

// Swap the price on the member's subscription. Throws with .userMessage
// set when it is something the caller should say as-is.
export async function applyPlanChange({ workspaceId, subscriptionId, tier }) {
  const creds = await loadStripeCreds(workspaceId);
  // Stripe needs the SubscriptionItem id to swap the price. Defense: the
  // subscription's own workspace must match when it names one, so a stale
  // id from a re-onboarded account cannot route the change to someone
  // else's customer.
  const sub = await fetchSubscription({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, subscriptionId });
  const item = sub?.items?.data?.[0];
  if (!item?.id) throw Object.assign(new Error('Stripe subscription has no items to swap'), { userMessage: true });
  if (sub.metadata?.workspace_id && sub.metadata.workspace_id !== workspaceId) {
    throw Object.assign(new Error('Subscription metadata mismatch'), { userMessage: true });
  }
  await updateSubscriptionPrice({
    secretKey: creds.secretKey, stripeAccount: creds.stripeAccount,
    subscriptionId, itemId: item.id, newPriceId: tier.stripe_price_id,
  });
}

// Ask the member. Stores the request on their membership (replacing any
// earlier one, whose link stops working) and emails them the link.
// Returns { sent: true } or { sent: false, reason }.
export async function requestPlanChange({ workspaceId, cm, tier, client }) {
  if (!client?.email) return { sent: false, reason: 'no-email' };
  const raw = generateRawToken(32);
  await sql`
    UPDATE client_memberships SET
      pending_membership_id = ${tier.id},
      pending_change_token_hash = ${hashPlanChangeToken(raw)},
      pending_change_at = NOW(),
      updated_at = NOW()
    WHERE id = ${cm.id} AND workspace_id = ${workspaceId}
  `;
  const branding = await fetchBranding(workspaceId);
  const business = branding.businessName || 'the business';
  const first = (client.name || '').split(/\s+/)[0] || 'there';
  const url = `${appUrl()}/invoice/plan-change/${encodeURIComponent(raw)}`;
  const mail = await sendEmailToClient({
    clientId: client.id, type: 'receipts', to: client.email,
    subject: `${business} would like to change your membership plan`,
    replyTo: branding.replyTo,
    html: emailShell({
      heading: 'A change to your membership needs your OK',
      branding,
      body: `<p>Hi ${escapeHtml(first)},</p>
        <p><strong>${escapeHtml(business)}</strong> would like to move your membership to a different plan.</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0;border-collapse:collapse;font-size:14px;line-height:1.55;">
          <tr><td style="padding:6px 16px 6px 0;color:#85827B;">Your plan now</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(cm.membership_name)} · ${escapeHtml(planPriceLabel(cm.price_cents, cm.interval))}</td></tr>
          <tr><td style="padding:6px 16px 6px 0;color:#85827B;">New plan</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(tier.name)} · ${escapeHtml(planPriceLabel(tier.price_cents, tier.interval))}</td></tr>
        </table>
        <p>Nothing changes and your card is not charged any differently unless you agree. Use the button below to look at the change and say yes or no. The link works for ${PLAN_CHANGE_DAYS} days.</p>`,
      ctaText: 'Review the change',
      ctaUrl: url,
      footer: `Questions? Reply to this email to reach ${escapeHtml(business)}.`,
    }),
  });
  if (!mail?.sent) {
    // Nobody holds the link, so do not leave a request waiting on it.
    await clearPlanChange({ workspaceId, cmId: cm.id });
    return { sent: false, reason: mail?.reason || 'not-sent' };
  }
  return { sent: true };
}

export async function clearPlanChange({ workspaceId, cmId }) {
  await sql`
    UPDATE client_memberships SET
      pending_membership_id = NULL, pending_change_token_hash = NULL, pending_change_at = NULL, updated_at = NOW()
    WHERE id = ${cmId} AND workspace_id = ${workspaceId}
  `;
}
