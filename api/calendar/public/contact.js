// POST /api/calendar/public/contact?slug=<slug>
//
// Public, no-auth "message before booking" entry point. Lets a
// prospect ask a question without committing to a slot:
//   1. Find the workspace by slug (404 if private/missing).
//   2. Find or create a clients row for the prospect's email - stage
//      defaults to 'lead' and source='public-contact' so the owner
//      sees them in their CRM as an inbound lead.
//   3. Find or create the (workspace, client) message thread.
//   4. Insert the message with sender='client', preview the thread,
//      bump unread_biz so it shows in the owner's inbox badge.
//   5. Email + push the owner ("New message from a prospect").
//
// Lives as a static sibling to [slug].js so Vercel routes static
// /api/calendar/public/contact here, and the dynamic [slug].js
// catches everything else under /api/calendar/public/.
import { sql } from '../../_lib/db.js';
import { readBody } from '../../_lib/body.js';
import { enforce, getClientIp, networkOfIp, sharedLimitReached } from '../../_lib/rate-limit.js';
import { validEmail } from '../../_lib/auth.js';
import { sendEmailToUser, emailShell } from '../../_lib/email.js';
import { fetchBranding } from '../../_lib/branding.js';
import { notifyOwnerSafe } from '../../_lib/push.js';
import { appUrl } from '../../_lib/tokens.js';
import { badRequest, methodNotAllowed, notFound, ok, serverError } from '../../_lib/json.js';
import { refusedOnThisHost } from '../../_lib/customDomains.js';
import { ensureSchemaApplied } from '../../_lib/ensureSchema.js';
import { fireClientCreatedWorkflows } from '../../_lib/workflows.js';
import { notifyLeadInstantReply } from '../../_lib/leadNotify.js';
import { loadWorkspaceAccess, archivedForbidden } from '../../_lib/businessAccess.js';
import { PUBLIC_FORM_PREVIEW_PREFIX } from '../../_lib/messages.js';

// `net` is the visitor's network (one IPv4 address, or the /64 an IPv6
// customer is handed). busyAt is a signal, not a gate. floodAt is the one
// shared number that does refuse: messages an hour to one business, counted
// only once the form is busy and only for requests the allowances above let
// through, so it takes well over a hundred addresses to reach.
export const CONTACT_LIMITS = { perNet: 10, busyAt: 60, perNetWhenBusy: 2, floodAt: 300 };

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    try { await ensureSchemaApplied(); } catch { /* tolerate */ }
    const slug = (req.query.slug || '').toString().toLowerCase();
    if (!slug) return badRequest(res, 'slug is required');

    // What one visitor may send (CONTACT_LIMITS). The business's own
    // total never turns a visitor away: it used to, so half a dozen
    // addresses could use it up and nobody else could write to the
    // business for the rest of the hour. Past it the form is "busy" and
    // each single network gets a small allowance of its own here.
    const L = CONTACT_LIMITS;
    const ip = getClientIp(req);
    const net = networkOfIp(ip);
    if (await enforce(req, res, [{ key: `contact:ip:${net}`, max: L.perNet, windowSeconds: 60 * 60 }])) return;
    const busy = await sharedLimitReached({ key: `contact:slug:${slug}`, max: L.busyAt, windowSeconds: 60 * 60 });
    if (busy && await enforce(req, res, [
      { key: `contact:busy:${net}|${slug}`, max: L.perNetWhenBusy, windowSeconds: 60 * 60 },
      { key: `contact:flood:${slug}`, max: L.floodAt, windowSeconds: 60 * 60 },
    ])) return;

    const settings = await sql`
      SELECT workspace_id FROM calendar_settings WHERE slug = ${slug}
    `;
    if (settings.rows.length === 0) return notFound(res, 'No booking page for that handle');
    const workspaceId = settings.rows[0].workspace_id;
    // On a connected domain, only its own business (api/_lib/customDomains.js).
    if (await refusedOnThisHost(req, res, workspaceId)) return;
    // Archived business (subscription lapsed): no new leads or messages.
    const access = await loadWorkspaceAccess(workspaceId);
    if (!access.active) return archivedForbidden(res);

    const body = await readBody(req);
    const name  = (body.name || '').toString().trim().slice(0, 200);
    const email = (body.email || '').toString().trim().toLowerCase().slice(0, 200);
    const text  = (body.message || '').toString().trim();
    if (!name)  return badRequest(res, 'Please share your name.');
    if (!email || !validEmail(email)) return badRequest(res, 'A valid email is required.');
    if (!text)  return badRequest(res, 'Please write a message.');
    if (text.length > 4000) return badRequest(res, 'Message is too long (4000 char max).');

    // Find or create the lead client row by email within this workspace.
    // We don't link to user_id here - that happens at signup if the
    // prospect later claims a portal account using the same email.
    let clientId = null;
    let isNewLead = false;
    let clientStage = null;
    // Someone the business already knows as more than a contact-form
    // enquiry: a signed-up client, or one the owner added or who booked.
    // This form cannot tell whether the person typing is them, so the
    // owner is told exactly that instead of "Casey messaged you".
    let knownClientName = null;
    const existing = await sql`
      SELECT id, name, email, stage, user_id, source FROM clients
       WHERE workspace_id = ${workspaceId}
         AND lower(email) = ${email}
       LIMIT 1
    `;
    if (existing.rows.length > 0) {
      clientId = existing.rows[0].id;
      clientStage = existing.rows[0].stage;
      const ex = existing.rows[0];
      if (ex.user_id || ex.stage !== 'lead' || ex.source !== 'public-contact') {
        knownClientName = ex.name || ex.email || 'a client';
      }
      // Backfill the name if we had nothing on file (saves the owner
      // a tap later). Defense-in-depth: re-include workspace_id on
      // the UPDATE so the public-contact flow can never write to a
      // client row outside the workspace it's posting for.
      if (!existing.rows[0].name && name) {
        await sql`
          UPDATE clients SET name = ${name}, updated_at = NOW()
           WHERE id = ${clientId} AND workspace_id = ${workspaceId}
        `;
      }
    } else {
      const ins = await sql`
        INSERT INTO clients (workspace_id, name, email, stage, source)
        VALUES (${workspaceId}, ${name}, ${email}, 'lead', 'public-contact')
        RETURNING *
      `;
      clientId = ins.rows[0].id;
      isNewLead = true;
      clientStage = 'lead';
      // A new lead in the CRM: fire the owner's lead_created /
      // client_created workflows exactly as a manual add would. Only on a
      // fresh INSERT - a prospect who already booked (and so already
      // fired these when the booking created their row) and then asks a
      // question here is matched above and does NOT fire again.
      await fireClientCreatedWorkflows({ workspaceId, client: ins.rows[0], source: 'public-contact' });
    }

    // "Instant reply to new leads" (ShareDrawer toggle): the same
    // acknowledgement the website contact form sends, so a prospect who
    // messages through the booking page or the embed widget isn't left
    // waiting either. Prospects only - an active/paused client messaging
    // their coach gets a human reply, not an auto-responder. Best-effort;
    // notifyLeadInstantReply never throws.
    if (isNewLead || clientStage === 'lead') {
      await notifyLeadInstantReply({ workspaceId, toEmail: email, leadName: name });
    }

    // Find or create the thread for (workspace, client). The two-way
    // mode default lets the owner reply normally.
    const tIns = await sql`
      INSERT INTO message_threads (workspace_id, client_id)
      VALUES (${workspaceId}, ${clientId})
      ON CONFLICT (workspace_id, client_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id
      RETURNING id
    `;
    const threadId = tIns.rows[0].id;

    // Insert the message. kind='public-contact' is what marks it as typed
    // into this form by someone who was not signed in: serializeMessage
    // (api/_lib/messages.js) turns that into the "not confirmed" notice in
    // both inboxes. Never store one of these without it.
    await sql`
      INSERT INTO messages (thread_id, sender, text, kind, meta)
      VALUES (${threadId}, 'client', ${text}, 'public-contact',
              ${JSON.stringify({ ip, source: 'public-contact' })}::jsonb)
    `;
    const preview = `${PUBLIC_FORM_PREVIEW_PREFIX}${text}`.slice(0, 200);
    await sql`
      UPDATE message_threads SET
        last_message_at      = NOW(),
        last_message_preview = ${preview},
        unread_biz           = unread_biz + 1
       WHERE id = ${threadId}
    `;

    // Notify the owner - push (if subscribed) + email (unless the owner muted message emails).
    notifyOwnerSafe({
      workspaceId,
      type: 'messages',
      payload: {
        title: knownClientName ? 'Contact form message, sender not confirmed' : `New message from ${name}`,
        body: knownClientName ? `With the email address of ${knownClientName}. ${text}`.slice(0, 200) : preview,
        url: `/messages?threadId=${threadId}`,
        tag: `prospect-${threadId}`,
      },
    });

    try {
      const branding = await fetchBranding(workspaceId);
      // Owner's email is on workspaces.owner_id → users.
      const owner = await sql`
        SELECT u.id, u.email, u.name FROM workspaces w JOIN users u ON u.id = w.owner_id AND u.deleted_at IS NULL WHERE w.id = ${workspaceId}
      `;
      const ownerEmail = owner.rows[0]?.email;
      if (ownerEmail) {
        await sendEmailToUser({ userId: owner.rows[0].id, type: 'messages',
          to: ownerEmail,
          subject: knownClientName
            ? `Contact form message with the email address of ${knownClientName}`
            : `New message from ${name}: question about booking`,
          // Set replyTo to the prospect - owner can hit Reply in their
          // mail client to respond directly without opening the app.
          replyTo: email,
          html: emailShell({
            heading: knownClientName ? 'A message from your contact form' : 'A prospect just messaged you',
            body: `<p>Hi ${escapeHtml((owner.rows[0]?.name || '').split(/\s+/)[0] || '')},</p>
              ${knownClientName
                ? `<p>Someone used your public contact form with the email address of your client <strong>${escapeHtml(knownClientName)}</strong> &lt;${escapeHtml(email)}&gt;. The form needs no sign-in, so Ivy cannot confirm who wrote this:</p>`
                : `<p><strong>${escapeHtml(name)}</strong> &lt;${escapeHtml(email)}&gt; sent you a message before booking:</p>`}
              <blockquote style="margin:16px 0;padding:12px 16px;border-left:3px solid #C7BFA8;background:#F6F5F1;border-radius:6px;font-size:14px;line-height:1.55;color:#3F3D38;white-space:pre-wrap;">${escapeHtml(text)}</blockquote>
              ${knownClientName
                ? `<p>It is in your Messages inbox under <strong>${escapeHtml(knownClientName)}</strong>, marked as coming from the contact form. If it asks for something that matters, check with them before you act on it.</p>`
                : `<p>This conversation is now in your Messages inbox under <strong>${escapeHtml(name)}</strong> - replying there sends them an email.</p>`}`,
            ctaText: 'Open conversation',
            ctaUrl: `${appUrl()}/messages?threadId=${threadId}`,
            footer: knownClientName
              ? `Replying to this email goes to ${escapeHtml(email)}, the address you have on file for ${escapeHtml(knownClientName)}.`
              : `Replying to this email goes straight to ${escapeHtml(name)}. The conversation is also tracked in your Ivy Messages inbox.`,
            branding,
          }),
        });
      }
    } catch (mailErr) {
      console.error('[public-contact] owner email failed:', mailErr.message);
    }

    return ok(res, { ok: true, threadId });
  } catch (err) {
    return serverError(res, err);
  }
}
