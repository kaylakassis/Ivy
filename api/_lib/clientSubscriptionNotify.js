// A client's recurring payment to a business failed (membership or program
// subscription went past_due on Stripe). Tell both sides once per
// transition: the owner gets a push, the client an email that says what to
// do. Best-effort: never throws, never blocks the webhook ack.
import { sql } from './db.js';
import { notifyOwnerSafe } from './push.js';
import { sendEmailToClient, emailShell } from './email.js';
import { fetchBranding } from './branding.js';
import { appUrl } from './tokens.js';

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function renderClientPaymentFailed({ business, firstName, label, branding }) {
  const biz = escapeHtml(business || 'the business');
  const what = escapeHtml(label || 'your subscription');
  const html = emailShell({
    heading: 'Payment did not go through',
    branding,
    body: `<p>Hi ${escapeHtml(firstName || 'there')},</p>
      <p>The latest payment for <strong>${what}</strong> with ${biz} did not go through.</p>
      <p>Your access continues for now while the payment is retried. To avoid losing it, update your card on your Billing page or reply to this email to sort it out with ${biz}.</p>`,
    ctaText: 'Open Billing',
    ctaUrl: `${appUrl()}/me/billing`,
    footer: `Questions? Reply to this email to reach ${biz}.`,
  });
  return { subject: `Payment failed: ${label || 'your subscription'} with ${business || 'your business'}`, html };
}

// kind: 'membership' | 'program'. label: tier or program title.
export async function notifyClientSubscriptionPastDue({ workspaceId, clientId, kind, label }) {
  try {
    const client = (await sql`
      SELECT id, name, email FROM clients WHERE id = ${clientId} AND workspace_id = ${workspaceId}
    `).rows[0];
    if (!client) return { sent: false };
    const noun = kind === 'program' ? 'program' : 'membership';
    notifyOwnerSafe({
      workspaceId, type: 'payments',
      payload: {
        title: 'Payment failed',
        body: `${client.name || client.email || 'A client'} · ${label || noun} payment did not go through. Stripe will retry.`,
        url: kind === 'program' ? '/programs' : '/finance',
        tag: `${noun}-past-due-${clientId}`,
      },
    });
    if (!client.email) return { sent: false };
    const branding = await fetchBranding(workspaceId);
    const rendered = renderClientPaymentFailed({
      business: branding.businessName,
      firstName: (client.name || '').split(/\s+/)[0],
      label,
      branding,
    });
    const r = await sendEmailToClient({
      clientId: client.id, type: 'invoices', to: client.email,
      subject: rendered.subject, html: rendered.html, replyTo: branding.replyTo,
    });
    return { sent: !!r?.sent };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[clientSubscriptionNotify] failed:', err.message);
    return { sent: false };
  }
}

// The business disconnected its payment account, which ends every
// membership and program subscription billed through it. The client did
// not ask for this, so they are told plainly: what ended, that it ended
// today, and that their card will not be charged for it again.
export function renderClientSubscriptionEnded({ business, firstName, kind, label, branding }) {
  // A business that never set its name still has to read naturally.
  const bizStart = escapeHtml(business || 'Your provider');
  const bizMid = escapeHtml(business || 'your provider');
  const isProgram = kind === 'program';
  const what = label
    ? (isProgram ? `your subscription to <strong>${escapeHtml(label)}</strong>` : `your <strong>${escapeHtml(label)}</strong> membership`)
    : (isProgram ? 'your program subscription' : 'your membership');
  const html = emailShell({
    heading: isProgram ? 'Your program subscription has ended' : 'Your membership has ended',
    branding,
    body: `<p>Hi ${escapeHtml(firstName || 'there')},</p>
      <p>${bizStart} has stopped taking payments through the account that billed ${what}, so it ended today.</p>
      <p>Your card will not be charged for it again. You do not need to do anything.</p>
      <p>If you have questions, or would like to carry on with ${bizMid}, reply to this email.</p>`,
    footer: `Questions? Reply to this email to reach ${bizMid}.`,
  });
  const withBiz = business ? ` with ${business}` : '';
  const subject = isProgram
    ? `Your subscription to ${label || 'a program'}${withBiz} has ended`
    : `Your ${label ? `${label} ` : ''}membership${withBiz} has ended`;
  return { subject, html };
}

// kind: 'membership' | 'program'. label: tier or program title. Sent as a
// receipt-class email: it is a notice about the client's own billing, so
// it is not one they can have muted. Best-effort: never throws.
export async function notifyClientSubscriptionEnded({ workspaceId, clientId, kind, label }) {
  try {
    if (!workspaceId || !clientId) return { sent: false };
    const client = (await sql`
      SELECT id, name, email FROM clients WHERE id = ${clientId} AND workspace_id = ${workspaceId}
    `).rows[0];
    if (!client?.email) return { sent: false };
    const branding = await fetchBranding(workspaceId);
    const rendered = renderClientSubscriptionEnded({
      business: branding.businessName,
      firstName: (client.name || '').split(/\s+/)[0],
      kind, label, branding,
    });
    const r = await sendEmailToClient({
      clientId: client.id, type: 'receipts', to: client.email,
      subject: rendered.subject, html: rendered.html, replyTo: branding.replyTo,
    });
    return { sent: !!r?.sent };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[clientSubscriptionNotify] ended notice failed:', err.message);
    return { sent: false };
  }
}
