// POST /api/website/form-submission
//
// Public - no auth. Accepts contact form / newsletter submissions from
// a published Ivy site, finds the owner's matching form destination
// (email or webhook), and delivers. Every submission is also persisted
// in `website_form_submissions` so owners see inbound traffic even when
// the destination temporarily fails.
//
// Body shape:
//   {
//     handle:   "rivers-coaching",     // identifies the site
//     formId:   "contact" | "newsletter" | <custom>,
//     payload:  { ... }                // fields the form collected
//     hp:       "..."                  // honeypot - non-empty = bot
//   }
//
// Spam controls: a hidden honeypot field (`hp`) that real users leave
// empty + a per-IP rate limit of 5 submissions / hour.

import { sql } from '../_lib/db.js';
import { readBody } from '../_lib/body.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { refusedOnThisHost } from '../_lib/customDomains.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import { enforce, getClientIp, networkOfIp, sharedLimitReached, claimCooldown } from '../_lib/rate-limit.js';
import { sendEmail, sendEmailToUser, emailShell } from '../_lib/email.js';
import { notifyLeadInstantReply, extractLeadContact } from '../_lib/leadNotify.js';
import { fetchWithTimeout } from '../_lib/fetchTimeout.js';
import { assertPublicHttpsUrl } from '../_lib/safeUrl.js';
import { fireClientCreatedWorkflows } from '../_lib/workflows.js';
import { notifyOwnerSafe } from '../_lib/push.js';
import { loadWorkspaceAccess, archivedForbidden } from '../_lib/businessAccess.js';
import { tryConsumeQuota, dailyCapsFor } from '../_lib/usageCounters.js';
import { oneEmailAddress } from '../../src/lib/oneEmail.js';

// How many submissions one site takes, whoever sends them. The per-visitor
// limit above is per network address, which a sender can change at will;
// without this a site's form could be made to send mail (to the address
// set in Editor, Forms, and the automatic reply) as fast as it was called.
// A busy solo business sees a handful of enquiries a day.
//
// Past these numbers the form does NOT turn visitors away: a dozen
// addresses could use the numbers up and nobody else could reach the
// business. Instead the submission is saved and nothing is sent for it on
// its own (no email or webhook, no automatic reply, no new lead, no
// notification). The owner gets the held ones together in ONE summary
// email an hour at most, so a real enquiry among them still arrives, and
// each single network gets perNetWhenBusy an hour. heldPerDay is the one
// number that does refuse: how many held submissions a site saves in a
// day. With one an hour per network a handful of addresses cannot get
// near it; it stops a very large flood from filling the database.
export const SITE_FORM_LIMITS = { perHour: 60, perDay: 300, perNetWhenBusy: 1, heldPerDay: 2000, summaryRows: 100 };
export const FORM_HELD_REASON = 'Held: this form got an unusual number of submissions. Waiting for the next summary email.';
export const FORM_SUMMARY_REASON = 'Held: this form got an unusual number of submissions. Sent to you in a summary email.';

// SSRF guard for owner-configured form-webhook delivery. This endpoint is
// PUBLIC (any visitor triggers it), so a delivery URL pointing at the cloud
// metadata endpoint or an internal host would let someone probe our network.
// assertPublicHttpsUrl requires https, refuses private / loopback /
// link-local literals AND resolves the hostname so a public-looking name
// that answers with a private address is refused too. The 5s timeout on
// the call below bounds the blast radius of anything that slips past.

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    await ensureSchemaApplied();
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return badRequest(res, 'Invalid body');

    // Honeypot - bots typically fill every field. Real users leave it
    // empty. Silent-accept (200 OK) so the bot's behavior signal is
    // hidden, but skip all downstream work.
    if (body.hp) return ok(res, { received: true });

    const handle  = String(body.handle || '').toLowerCase().trim();
    const formId  = String(body.formId || 'contact').slice(0, 64);
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : null;
    if (!handle || !payload) return badRequest(res, 'handle + payload are required');

    // Cap payload size to keep abuse cheap. 8KB JSON is generous for a
    // form; anything bigger is probably an attack or an accidental file
    // upload (forms shouldn't carry files via this endpoint).
    if (JSON.stringify(payload).length > 8000) return badRequest(res, 'Payload too large');

    // 5 submissions per IP per hour. Honest users hit forms once.
    const ip = getClientIp(req);
    if (await enforce(req, res, [{ key: `form:${ip}`, max: 5, windowSeconds: 3600 }])) return;

    const found = await sql`
      SELECT id, business_name, handle, form_destinations, workspace_id,
             custom_domain, domain_status
      FROM websites
      WHERE handle = ${handle} AND published_at IS NOT NULL
    `;
    if (found.rows.length === 0) return badRequest(res, 'Site not found');
    const site = found.rows[0];
    // On a connected domain, only its own business (api/_lib/customDomains.js).
    if (await refusedOnThisHost(req, res, site.workspace_id)) return;
    // Archived business (subscription lapsed): no new leads, exactly like
    // the booking-page contact form (api/calendar/public/contact.js). The
    // site itself already shows the "no longer available" page; this
    // stops a cached copy or a direct POST from still feeding the CRM,
    // the owner's inbox and the auto-reply.
    const access = await loadWorkspaceAccess(site.workspace_id);
    if (!access.active) return archivedForbidden(res);

    // Both counters are always counted (no short-circuit).
    const overHour = await sharedLimitReached({ key: `form:site:${site.id}`, max: SITE_FORM_LIMITS.perHour, windowSeconds: 3600 });
    const overDay = await sharedLimitReached({ key: `form:site-day:${site.id}`, max: SITE_FORM_LIMITS.perDay, windowSeconds: 86400 });
    const held = overHour || overDay;
    if (held && await enforce(req, res, [
      { key: `form:busy:${networkOfIp(ip)}|${site.id}`, max: SITE_FORM_LIMITS.perNetWhenBusy, windowSeconds: 3600 },
      { key: `form:flood:${site.id}`, max: SITE_FORM_LIMITS.heldPerDay, windowSeconds: 86400 },
    ])) return;

    // Record the submission first - that way even if the destination
    // fails the owner can still see the data on their next login.
    const inserted = await sql`
      INSERT INTO website_form_submissions (website_id, form_id, payload)
      VALUES (${site.id}, ${formId}, ${JSON.stringify(payload)}::jsonb)
      RETURNING id
    `;
    const submissionId = inserted.rows[0].id;

    if (held) {
      await sql`
        UPDATE website_form_submissions SET delivered = FALSE, delivery_err = ${FORM_HELD_REASON}
        WHERE id = ${submissionId}
      `;
      await sendHeldSummary(site);
      return ok(res, { received: true, delivered: false });
    }
    // Calm again: anything still waiting from a busy spell goes out now.
    const waiting = await sql`
      SELECT 1 FROM website_form_submissions
       WHERE website_id = ${site.id} AND delivery_err = ${FORM_HELD_REASON} LIMIT 1
    `;
    if (waiting.rows.length > 0) await sendHeldSummary(site);

    // Look up the destination for this formId. If none is configured,
    // fall back to "email the workspace owner". That way a site that's
    // published without explicit form setup still delivers leads.
    const dests = Array.isArray(site.form_destinations) ? site.form_destinations : [];
    const dest = dests.find((d) => d && d.formId === formId);
    // The email destination is one valid address or it is not used: a
    // list, an array or half an address falls through to the owner's own
    // inbox below.
    const destEmail = dest && dest.type === 'email' ? oneEmailAddress(dest.config?.to) : null;

    let deliveryErr = null;
    let delivered  = false;
    try {
      if (dest && dest.type === 'webhook' && dest.config?.url) {
        const safeUrl = await assertPublicHttpsUrl(dest.config.url, { what: 'Webhook URL' });
        // Redirects are not followed. The address above was checked; an
        // address it redirects to was not, and following it would let a
        // public webhook URL send this request on to an internal one.
        const r = await fetchWithTimeout(safeUrl, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            site: site.handle,
            formId,
            payload,
            submittedAt: new Date().toISOString(),
          }),
        }, 5000);
        if (r.status >= 300 && r.status < 400) throw new Error('Webhook answered with a redirect. Use the final address.');
        if (!r.ok) throw new Error(`Webhook returned ${r.status}`);
        delivered = true;
      } else if (destEmail) {
        await deliverByEmail({ to: destEmail, site, formId, payload });
        delivered = true;
      } else {
        // Default: email the workspace owner, resolved through
        // workspaces.owner_id. (memberships is the client-subscription
        // table and has no user_id; the old join threw every time, so no
        // site without an explicit destination ever delivered a lead.)
        const owner = await sql`
          SELECT u.id, u.email
          FROM workspaces w
          JOIN users u ON u.id = w.owner_id
          WHERE w.id = ${site.workspace_id} AND u.deleted_at IS NULL
          LIMIT 1
        `;
        const to = owner.rows[0]?.email;
        if (to) {
          const outcome = await deliverByEmail({ to, site, formId, payload, ownerUserId: owner.rows[0].id });
          // Muted: the owner turned off message emails. The submission is
          // stored and visible in Ivy; record why no email went out.
          if (outcome === 'muted') deliveryErr = 'Owner turned off message emails';
          else if (outcome === 'quota') deliveryErr = 'Daily email limit reached. The submission is saved.';
          else delivered = true;
        } else {
          deliveryErr = 'No destination configured + no workspace owner email';
        }
      }
    } catch (e) {
      deliveryErr = e.message || 'Delivery failed';
    }

    await sql`
      UPDATE website_form_submissions
      SET delivered = ${delivered}, delivery_err = ${deliveryErr}
      WHERE id = ${submissionId}
    `;

    // Instant lead reply: acknowledge the prospect right away with the
    // booking link (per-workspace toggle, default on). Skip the newsletter
    // form - a "thanks for reaching out" reply makes no sense for a
    // subscribe box. Best-effort; never blocks the 200.
    if (formId !== 'newsletter' && site.workspace_id) {
      const { email: leadEmail, name: leadName } = extractLeadContact(payload);
      let leadClientId = null;
      if (leadEmail) {
        // Put the prospect in the owner's CRM as a lead (find-or-create by
        // email within the workspace, like the booking-page contact form)
        // and fire lead_created / client_created workflows for a NEW row
        // only - a returning visitor doesn't re-trigger. Best-effort: a
        // CRM hiccup must never fail a delivered form.
        leadClientId = await recordWebsiteLead({ workspaceId: site.workspace_id, email: leadEmail, name: leadName, handle: site.handle });
        await notifyLeadInstantReply({ workspaceId: site.workspace_id, toEmail: leadEmail, leadName });
      }
      // Owner push: a new enquiry is time-sensitive. The body names the
      // person (from the form) but never echoes the free-text fields, so
      // nothing private sits on a lock screen. Opens the lead's record
      // when one exists, else the inbox of form leads (Clients).
      await notifyOwnerSafe({
        workspaceId: site.workspace_id,
        type: 'messages',
        payload: {
          title: 'New website enquiry',
          body: `${String(leadName || leadEmail || 'Someone').slice(0, 80)} filled in your ${String(formId).slice(0, 40)} form.`,
          url: leadClientId ? `/clients?id=${leadClientId}` : '/clients',
          tag: `form-${submissionId}`,
        },
      });
    }

    return ok(res, { received: true, delivered });
  } catch (err) {
    return serverError(res, err);
  }
}

// The held submissions, together, to the owner's account email: once an
// hour at most per site (the first one goes out at once). Best-effort: a
// failure leaves them waiting for the next try.
async function sendHeldSummary(site) {
  try {
    const c = await claimCooldown(`form:held-summary:${site.id}`, 3600);
    if (!c.claimed) return;
    const held = await sql`
      SELECT id, form_id, payload, submitted_at FROM website_form_submissions
       WHERE website_id = ${site.id} AND delivery_err = ${FORM_HELD_REASON}
       ORDER BY submitted_at ASC
    `;
    if (held.rows.length === 0) return;
    const owner = await sql`
      SELECT u.id, u.email FROM workspaces w JOIN users u ON u.id = w.owner_id
       WHERE w.id = ${site.workspace_id} AND u.deleted_at IS NULL LIMIT 1
    `;
    if (!owner.rows[0]?.email) return;
    const shown = held.rows.slice(0, SITE_FORM_LIMITS.summaryRows);
    const more = held.rows.length - shown.length;
    const blocks = shown.map((r) => {
      const fields = Object.entries(r.payload || {}).map(([k, v]) => `<strong>${escapeHtml(String(k).slice(0, 60))}:</strong> ${escapeHtml(String(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 600))}`).join('<br>');
      return `<div style="margin:0 0 14px;padding:10px 12px;border:1px solid #E5E2DA;border-radius:8px;font-size:13px;line-height:1.5">
        <div style="color:#85827B;font-size:12px">${escapeHtml(r.form_id)} form, ${escapeHtml(new Date(r.submitted_at).toUTCString())}</div>${fields}</div>`;
    }).join('');
    const html = emailShell({
      heading: 'Your website form is unusually busy',
      body: `<p>The form on <strong>${escapeHtml(site.business_name || site.handle)}</strong> got far more submissions than usual, so they are not being emailed one by one and no automatic reply is sent. Here ${shown.length === 1 ? 'is the one' : `are the ${shown.length}`} held since the last summary. Some may not be from real people.</p>
        ${blocks}${more > 0 ? `<p>${more} more came in and are not shown.</p>` : ''}
        <p>This lifts by itself when it calms down.</p>`,
    });
    const r = await sendEmailToUser({
      userId: owner.rows[0].id, type: 'messages', to: owner.rows[0].email,
      subject: `${held.rows.length} held form submission${held.rows.length === 1 ? '' : 's'} - ${site.business_name || site.handle}`, html,
    });
    // Not sent because of a failure or the daily email allowance: they
    // stay waiting for the next summary.
    if (r?.ok === false || r?.reason === 'workspace-quota-exceeded') return;
    await sql.query(
      'UPDATE website_form_submissions SET delivered = $3, delivery_err = $2 WHERE id = ANY($1::uuid[])',
      [held.rows.map((x) => x.id), r?.sent ? FORM_SUMMARY_REASON : 'Owner turned off message emails', !!r?.sent],
    );
  } catch (err) {
    console.error(`[form-submission] held summary failed (${site.handle}):`, err.message);
  }
}

async function recordWebsiteLead({ workspaceId, email, name, handle }) {
  try {
    const existing = await sql`
      SELECT id FROM clients
       WHERE workspace_id = ${workspaceId} AND lower(email) = ${email}
       LIMIT 1
    `;
    if (existing.rows.length > 0) return existing.rows[0].id;
    // clients.name is NOT NULL - fall back to the address's local part
    // when the form didn't collect a name.
    const clientName = (name || '').trim() || email.split('@')[0];
    const ins = await sql`
      INSERT INTO clients (workspace_id, name, email, stage, source)
      VALUES (${workspaceId}, ${clientName}, ${email}, 'lead', 'Website form')
      RETURNING *
    `;
    await fireClientCreatedWorkflows({ workspaceId, client: ins.rows[0], source: 'website-form' });
    return ins.rows[0].id;
  } catch (err) {
    console.error(`[form-submission] lead record failed (${handle}):`, err.message);
    return null;
  }
}

async function deliverByEmail({ to, site, formId, payload, ownerUserId = null }) {
  const subject = `New ${formId} submission - ${site.business_name || site.handle}`;
  // Link to the site the way the owner brands it: their verified custom
  // domain when connected, the platform URL otherwise.
  const siteUrl = site.custom_domain && site.domain_status === 'verified'
    ? `https://${String(site.custom_domain).replace(/^https?:\/\//, '').replace(/\/+$/, '')}`
    : `https://joinivy.ai/site/${site.handle}`;
  const rows = Object.entries(payload || {}).map(([k, v]) => `
    <tr>
      <td style="padding:8px 12px;color:#5C5A55;font-size:12px;text-transform:uppercase;letter-spacing:0.05em">${escapeHtml(k)}</td>
      <td style="padding:8px 12px;color:#1A1A1A;font-size:14px">${escapeHtml(typeof v === 'string' ? v : JSON.stringify(v))}</td>
    </tr>`).join('');
  const html = emailShell({
    heading: 'New form submission',
    body: `Someone submitted your <strong>${escapeHtml(formId)}</strong> form on
      <a href="${escapeHtml(siteUrl)}">${escapeHtml(site.business_name || site.handle)}</a>.
      <table style="margin-top:18px;border-collapse:collapse;width:100%">${rows}</table>`,
    footer: 'You can change where these go in Editor → Forms.',
  });
  // Owner's own inbox (no explicit destination): a lead notice the owner
  // can mute under Messages emails, so it goes through the preference
  // gate. An explicit destination is an address the owner typed in
  // Editor → Forms for exactly this, so it is delivered as configured.
  if (ownerUserId) {
    const r = await sendEmailToUser({ userId: ownerUserId, type: 'messages', to, subject, html });
    if (r.ok === false) throw new Error(r.reason || 'Email failed');
    if (r.sent) return 'sent';
    return r.reason === 'workspace-quota-exceeded' ? 'quota' : 'muted';
  }
  // It still counts against the business's daily email allowance like
  // every other email it sends; this path used to skip the count.
  const q = await tryConsumeQuota(site.workspace_id, 'email', (await dailyCapsFor(site.workspace_id)).email);
  if (!q.ok) throw new Error('Daily email limit reached. The submission is saved.');
  const r = await sendEmail({ to, subject, html });
  if (r?.ok === false) throw new Error(r.reason || r.skipped || 'Email failed');
  return 'sent';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
