// Workflow runtime. Two entry points:
//
//   triggerWorkflow({ workspaceId, triggerType, client, context })
//     Fired inline from the endpoint that matches the trigger (e.g.
//     clients/index.js POST → 'client_created'). Looks up enabled
//     workflows of that type and runs them.
//
//   evaluateScheduledWorkflows({ workspaceId? })
//     Called by the daily workflow cron. Queries the DB for clients
//     that match `client_inactive` / `booking_completed` conditions
//     and fires the matching workflows.
//
// Actions are run sequentially. Per-action failure doesn't abort the
// run - the action_result records 'failed' and the workflow continues.
// Whole-run status is 'succeeded' (all ok), 'partial' (some failed),
// 'failed' (none succeeded), or 'skipped' (dedupe / no actions).
//
// Dedupe: a (workflow_id, client_id) tuple fires at most once per
// calendar day. Without this, a client created at 11:59pm and again
// at 12:01am would receive duplicate emails.
import { sql } from './db.js';
import { sendEmailToClient, emailShell } from './email.js';
import { fetchBranding } from './branding.js';
import { sendClientSms } from './sms.js';
import { createDraftInvoice } from './finance.js';
import { appUrl } from './tokens.js';
import { sendDocumentForSigning } from './documents.js';
import { sanitizeDocHtml } from '../../src/lib/docHtml.js';

const VALID_TRIGGERS = new Set(['lead_created', 'client_created', 'client_inactive', 'booking_completed']);
const VALID_ACTIONS  = new Set([
  'send_email', 'send_sms', 'create_task', 'send_document',
  'create_invoice', // DRAFT an invoice for the client from fixed line items (never auto-sends)
  'wait',           // pause N days/hours, resume from the next action via cron
  'if_has_tag',     // skip remaining actions if client.tags does NOT include cfg.tag
  'if_lacks_tag',   // skip remaining actions if client.tags DOES include cfg.tag
]);

// The button on an automation's email. The link is written into mail that
// goes to clients on its own, so it is held to one shape: a full https://
// address with no spaces, quotes or angle brackets and no "name@" in front
// of the host (https://bank.example@elsewhere.example reads as the bank
// and opens elsewhere). Returns the link, or null when it is not one.
// {{tokens}} are allowed and checked again once filled in.
export const DEFAULT_CTA_TEXT = 'Open link';
export function cleanCtaUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 2000) return null;
  const filled = s.replace(/\{\{\s*\w+\s*\}\}/g, 'x');
  if (!/^https:\/\//i.test(filled)) return null;
  // eslint-disable-next-line no-control-regex
  if (/["'<>`\\\s\u0000-\u001f\u007f]/.test(filled)) return null;
  try {
    const u = new URL(filled);
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
  } catch { return null; }
  return s;
}

export function validateWorkflowShape(body) {
  const name = (body.name || '').toString().trim();
  if (!name) throw new Error('Workflow name is required');
  if (name.length > 200) throw new Error('Workflow name too long');
  const triggerType = (body.triggerType || '').toString();
  if (!VALID_TRIGGERS.has(triggerType)) {
    throw new Error('Invalid trigger type');
  }
  const triggerConfig = body.triggerConfig && typeof body.triggerConfig === 'object'
    ? body.triggerConfig : {};
  if (triggerType === 'client_inactive' || triggerType === 'booking_completed') {
    const d = Number(triggerConfig.daysInactive ?? triggerConfig.daysAfter);
    if (!Number.isFinite(d) || d < 1 || d > 3650) {
      throw new Error('Trigger needs a daysInactive (or daysAfter) in [1, 3650]');
    }
  }
  const actions = Array.isArray(body.actions) ? body.actions : [];
  if (actions.length === 0) throw new Error('At least one action is required');
  if (actions.length > 20) throw new Error('No more than 20 actions per workflow');
  const cleanedActions = actions.map((a, i) => {
    if (!a || typeof a !== 'object') throw new Error(`Action ${i + 1} is malformed`);
    if (!VALID_ACTIONS.has(a.type)) throw new Error(`Action ${i + 1}: unknown type "${a.type}"`);
    let cfg = a.config && typeof a.config === 'object' ? a.config : {};
    if (a.type === 'send_email') {
      const subj = String(cfg.subject || '').trim();
      const body = String(cfg.body || '').trim();
      if (!subj) throw new Error(`Action ${i + 1}: email subject is required`);
      if (!body) throw new Error(`Action ${i + 1}: email body is required`);
      // Heading and button: everything else the email can carry. Stored
      // as plain trimmed text, the link only in the one shape above.
      const heading = String(cfg.heading ?? '').trim();
      const ctaText = String(cfg.ctaText ?? '').trim();
      for (const k of ['heading', 'ctaText', 'ctaUrl']) {
        if (cfg[k] != null && typeof cfg[k] !== 'string') throw new Error(`Action ${i + 1}: ${k} must be text`);
      }
      const rawUrl = String(cfg.ctaUrl ?? '').trim();
      if (heading.length > 200) throw new Error(`Action ${i + 1}: the email heading is too long (200 characters at most)`);
      if (ctaText.length > 60) throw new Error(`Action ${i + 1}: the button label is too long (60 characters at most)`);
      const ctaUrl = rawUrl ? cleanCtaUrl(rawUrl) : null;
      if (rawUrl && !ctaUrl) throw new Error(`Action ${i + 1}: the button link must be a full https:// address with no spaces or quotes`);
      if (ctaText && !ctaUrl) throw new Error(`Action ${i + 1}: the button needs a link (an https:// address)`);
      cfg = { ...cfg, heading, ctaText, ctaUrl: ctaUrl || '' };
    }
    if (a.type === 'send_sms') {
      const body = String(cfg.body || '').trim();
      if (!body) throw new Error(`Action ${i + 1}: SMS body is required`);
    }
    if (a.type === 'create_task') {
      const title = String(cfg.title || '').trim();
      if (!title) throw new Error(`Action ${i + 1}: task title is required`);
    }
    if (a.type === 'send_document') {
      if (!cfg.templateId) throw new Error(`Action ${i + 1}: pick a document template`);
    }
    if (a.type === 'create_invoice') {
      // Fixed line items the owner defines up front — deterministic + reviewable.
      // Draft-only; never auto-sends. Each item needs a description and a rate.
      const items = Array.isArray(cfg.items) ? cfg.items : [];
      if (items.length === 0) throw new Error(`Action ${i + 1}: add at least one invoice line item`);
      if (items.length > 50) throw new Error(`Action ${i + 1}: too many line items`);
      for (const it of items) {
        if (!it || typeof it !== 'object') throw new Error(`Action ${i + 1}: each line item must be an object`);
        if (!String(it.description || '').trim()) throw new Error(`Action ${i + 1}: each line item needs a description`);
        const rate = Number(it.rate);
        if (!Number.isFinite(rate) || rate < 0) throw new Error(`Action ${i + 1}: each line item needs a non-negative rate`);
      }
      if (cfg.taxRate != null) {
        const t = Number(cfg.taxRate);
        if (!Number.isFinite(t) || t < 0 || t > 100) throw new Error(`Action ${i + 1}: taxRate must be 0-100`);
      }
      if (cfg.dueInDays != null) {
        const d = Number(cfg.dueInDays);
        if (!Number.isInteger(d) || d < 0 || d > 365) throw new Error(`Action ${i + 1}: dueInDays must be 0-365`);
      }
    }
    if (a.type === 'wait') {
      const d = Number(cfg.days || 0);
      const h = Number(cfg.hours || 0);
      if (!Number.isFinite(d) || !Number.isFinite(h) || d < 0 || h < 0) {
        throw new Error(`Action ${i + 1}: wait needs days + hours (non-negative numbers)`);
      }
      if (d === 0 && h === 0) {
        throw new Error(`Action ${i + 1}: wait must be at least 1 hour`);
      }
      if (d > 365) throw new Error(`Action ${i + 1}: wait can't exceed 365 days`);
    }
    if (a.type === 'if_has_tag' || a.type === 'if_lacks_tag') {
      const tag = String(cfg.tag || '').trim();
      if (!tag) throw new Error(`Action ${i + 1}: condition needs a tag`);
    }
    return { type: a.type, config: cfg };
  });
  return {
    name,
    description: body.description ? String(body.description).slice(0, 1000) : null,
    triggerType,
    triggerConfig,
    actions: cleanedActions,
    enabled: body.enabled == null ? true : !!body.enabled,
  };
}

// Resolves {{token}} placeholders in subject/body strings. Tokens we
// support today: firstName, clientName, businessName, ownerName.
// `enc` is applied to each value: a link passes encodeURIComponent so a
// client's name cannot add anything to the address but text.
function renderTokens(s, ctx, enc = (v) => v) {
  if (!s) return s;
  return String(s).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
    const v = ctx[key];
    return v == null ? '' : enc(String(v));
  });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Public entry point. workspaceId is required; client is the row that
// caused the trigger (with name/email/phone/id/sms_consent_at). The
// optional context bag is logged on workflow_runs for diagnosis.
export async function triggerWorkflow({ workspaceId, triggerType, client, context = {} }) {
  if (!workspaceId || !triggerType) return { fired: 0 };
  if (!VALID_TRIGGERS.has(triggerType)) return { fired: 0 };

  const { rows: workflows } = await sql`
    SELECT * FROM workflows
     WHERE workspace_id = ${workspaceId}
       AND trigger_type = ${triggerType}
       AND enabled = TRUE
     ORDER BY created_at ASC
  `;
  if (workflows.length === 0) return { fired: 0 };

  let fired = 0;
  for (const wf of workflows) {
    // eslint-disable-next-line no-await-in-loop
    const out = await runWorkflow({ workflow: wf, client, context });
    if (out.status !== 'skipped') fired++;
  }
  return { fired };
}

// Every path that INSERTs a clients row calls this once with the new row
// (manual add, public booking, booking-page / embed contact form, website
// form, CSV import, Ivy's add_client, owner-side booking). Fires
// client_created always and lead_created when the row's stage is 'lead'
// - the same rule api/clients/index.js has always used. Never throws:
// a workflow failure must not fail the request that created the client.
// Callers only invoke this on a fresh INSERT (never when an existing
// client was matched by email), so a prospect who books and then uses
// the contact form fires once, not twice.
export async function fireClientCreatedWorkflows({ workspaceId, client, source }) {
  if (!workspaceId || !client?.id) return { fired: 0 };
  let fired = 0;
  try {
    const context = { source };
    const a = await triggerWorkflow({ workspaceId, triggerType: 'client_created', client, context });
    fired += a.fired;
    if (client.stage === 'lead') {
      const b = await triggerWorkflow({ workspaceId, triggerType: 'lead_created', client, context });
      fired += b.fired;
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[workflows] client-created trigger failed (${source}):`, err.message);
  }
  return { fired };
}

// Cheap pre-check for bulk paths (CSV import): one query tells the caller
// whether firing per-row is worth it at all.
export async function hasClientCreatedWorkflows(workspaceId) {
  if (!workspaceId) return false;
  const { rows } = await sql`
    SELECT 1 FROM workflows
     WHERE workspace_id = ${workspaceId}
       AND enabled = TRUE
       AND trigger_type IN ('client_created', 'lead_created')
     LIMIT 1
  `;
  return rows.length > 0;
}

// ── One run at a time ────────────────────────────────────────────────
// The dedupe check below reads workflow_runs, and the run's row is only
// written after its emails and texts have gone. Two runs for the same
// automation and client that overlap (a client saved twice in a moment,
// a retried request, two scheduler runs) both found "no earlier run" and
// both sent. A run now takes a lease first, in one statement, so only one
// of them can be inside at a time; the other skips, exactly as if the
// dedupe check had caught it.
const RUN_LEASE_MINUTES = 15; // longer than any one function may run

// true = the lease is ours. A row left by a run that was cut off is taken
// over once it has expired.
export async function takeRunLease(key) {
  try {
    const { rows } = await sql`
      INSERT INTO workflow_run_leases (lease_key, expires_at)
      VALUES (${key}, NOW() + ${`${RUN_LEASE_MINUTES} minutes`}::interval)
      ON CONFLICT (lease_key) DO UPDATE SET expires_at = EXCLUDED.expires_at
        WHERE workflow_run_leases.expires_at < NOW()
      RETURNING lease_key
    `;
    return rows.length > 0;
  } catch (err) {
    // The lease is an extra guard on top of the dedupe check. If its
    // table cannot be reached, automations keep running as they did
    // before it existed instead of stopping altogether.
    // eslint-disable-next-line no-console
    console.error('[workflows] run lease unavailable:', err.message);
    return true;
  }
}
export async function releaseRunLease(key) {
  await sql`DELETE FROM workflow_run_leases WHERE lease_key = ${key}`.catch(() => {});
}

// The same thing the dedupe check keys on: one booking occurrence for a
// booking trigger, otherwise one client per UTC day. null = nothing to
// guard (no client row), or a resumed run (leased by its waiting row in
// resumeWaitingWorkflows).
export function runLeaseKey({ workflow, client, context = {}, isResume = false }) {
  if (isResume || !client?.id || !workflow?.id) return null;
  if (context?.bookingId) {
    const occ = context.occurrenceDate != null ? String(context.occurrenceDate) : '';
    return `run:${workflow.id}:${client.id}:b:${context.bookingId}:${occ}`;
  }
  return `run:${workflow.id}:${client.id}:d:${new Date().toISOString().slice(0, 10)}`;
}

async function runWorkflow(args) {
  const key = runLeaseKey(args);
  if (!key) return runWorkflowNow(args);
  if (!(await takeRunLease(key))) return { status: 'skipped' };
  try {
    return await runWorkflowNow(args);
  } finally {
    await releaseRunLease(key);
  }
}

// Executes one workflow for one client. Handles dedupe + per-action
// error trapping + insert of the workflow_runs audit row.
//
// startIndex defaults to 0 - when a workflow resumes after a `wait`
// action, the cron passes the index of the next action to execute.
// isResume tells us to skip the same-day dedupe check (a wait that
// crosses midnight would otherwise re-trigger dedupe).
async function runWorkflowNow({ workflow, client, context = {}, startIndex = 0, isResume = false }) {
  // Dedupe: skip if this workflow already fired for this client today.
  // Resumed runs bypass dedupe - they're the SAME logical run, just
  // continuing across a wait boundary.
  //
  // Both casts MUST go through UTC so this query uses the
  // idx_workflow_runs_dedupe partial index defined in schema.js - the
  // index is built on `(triggered_at AT TIME ZONE 'UTC')::date`, so
  // a session-tz `triggered_at::date` cast would (a) miss the index
  // and (b) potentially disagree with the index on what "today"
  // means around midnight UTC.
  if (client?.id && !isResume) {
    // Booking-tied triggers dedupe per BOOKING + OCCURRENCE: a recurring
    // series fires the workflow once per completed occurrence (a given
    // single booking still fires at most once). Other triggers keep the
    // per-client-per-UTC-day guard (which uses idx_workflow_runs_dedupe).
    //
    // The `OR occurrenceDate IS NULL` clause treats a legacy run row
    // (written before per-occurrence keying) as already-fired for that
    // booking, so deploying this can't re-fire a booking that already ran.
    const occ = context?.occurrenceDate != null ? String(context.occurrenceDate) : null;
    const dup = context?.bookingId
      ? await sql`
          SELECT id FROM workflow_runs
           WHERE workflow_id = ${workflow.id}
             AND context->>'bookingId' = ${String(context.bookingId)}
             AND (context->>'occurrenceDate' = ${occ}
                  OR context->>'occurrenceDate' IS NULL)
           LIMIT 1
        `
      : await sql`
          SELECT id FROM workflow_runs
           WHERE workflow_id = ${workflow.id}
             AND client_id = ${client.id}
             AND (triggered_at AT TIME ZONE 'UTC')::date
                 = (NOW() AT TIME ZONE 'UTC')::date
           LIMIT 1
        `;
    if (dup.rows.length > 0) {
      return { status: 'skipped' };
    }
  }

  // Build the token bag once per run.
  const branding = await fetchBranding(workflow.workspace_id).catch(() => ({}));
  const ownerName = branding.ownerName || '';
  const businessName = branding.businessName || 'Your business';
  const firstName = (client?.name || '').split(/\s+/)[0] || 'there';
  const tokens = {
    firstName,
    clientName:   client?.name || 'there',
    businessName,
    ownerName,
  };

  const actions = Array.isArray(workflow.actions) ? workflow.actions : [];
  const results = [];
  let okCount = 0, failCount = 0;
  let waited = false;
  let conditionFailed = false;

  // i starts at startIndex so resumed runs pick up where the prior
  // wave left off. Each iteration either: (a) hits a wait → persists
  // a pending row and breaks; (b) hits a failing condition → skips the
  // rest; (c) executes the action.
  for (let i = startIndex; i < actions.length; i++) {
    const a = actions[i];

    // wait: persist a pending row and stop. The cron resumes from i+1.
    if (a.type === 'wait') {
      const cfg = a.config || {};
      const days = Number(cfg.days || 0);
      const hours = Number(cfg.hours || 0);
      const intervalSql = `${days} days ${hours} hours`;
      await sql`
        INSERT INTO workflow_pending_runs (
          workflow_id, workspace_id, client_id, client_snapshot,
          next_action_index, resume_at, context
        ) VALUES (
          ${workflow.id}, ${workflow.workspace_id}, ${client?.id || null},
          ${JSON.stringify({
            id: client?.id || null,
            name: client?.name || null,
            email: client?.email || null,
            phone: client?.phone || null,
            sms_consent_at: client?.sms_consent_at || null,
            tags: client?.tags || [],
          })}::jsonb,
          ${i + 1},
          NOW() + ${intervalSql}::interval,
          ${JSON.stringify(context)}::jsonb
        )
      `;
      results.push({ type: 'wait', status: 'queued', days, hours });
      waited = true;
      break;
    }

    // if_has_tag / if_lacks_tag: gate the rest of the workflow on a
    // client.tag check. Tags are case-insensitive matched.
    if (a.type === 'if_has_tag' || a.type === 'if_lacks_tag') {
      const targetTag = String(a.config?.tag || '').toLowerCase();
      const tags = Array.isArray(client?.tags) ? client.tags.map((t) => String(t).toLowerCase()) : [];
      const has = tags.includes(targetTag);
      const passes = a.type === 'if_has_tag' ? has : !has;
      results.push({ type: a.type, status: passes ? 'pass' : 'stop', tag: targetTag, has });
      if (!passes) {
        conditionFailed = true;
        break;
      }
      continue;
    }

    // Regular action - execute, capture pass/fail, continue loop.
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await executeAction({
        action: a, workflow, client, tokens, branding,
      });
      results.push({ type: a.type, status: 'ok', ...r });
      okCount++;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[workflow ${workflow.id}] action ${a.type} failed:`, err.message);
      results.push({ type: a.type, status: 'failed', error: err.message });
      failCount++;
    }
  }

  let status;
  if (waited) status = 'waiting';
  else if (conditionFailed && okCount === 0 && failCount === 0) status = 'stopped';
  else if (okCount === 0 && failCount === 0) status = 'skipped';
  else if (failCount === 0) status = 'succeeded';
  else if (okCount === 0)   status = 'failed';
  else                      status = 'partial';

  await sql`
    INSERT INTO workflow_runs (
      workflow_id, workspace_id, client_id, status, action_results, context
    ) VALUES (
      ${workflow.id}, ${workflow.workspace_id}, ${client?.id || null},
      ${status},
      ${JSON.stringify(results)}::jsonb,
      ${JSON.stringify(context)}::jsonb
    )
  `;
  await sql`
    UPDATE workflows SET last_run_at = NOW(), updated_at = NOW()
     WHERE id = ${workflow.id}
  `;

  return { status, results };
}

async function executeAction({ action, workflow, client, tokens, branding }) {
  const cfg = action.config || {};

  if (action.type === 'send_email') {
    if (!client?.email) {
      throw new Error('Client has no email on file');
    }
    const subject = renderTokens(cfg.subject, tokens);
    const bodyText = renderTokens(cfg.body, tokens);
    // The button: only a link that passes cleanCtaUrl once its tokens are
    // filled in (an automation saved before links were checked may hold
    // anything). A link with no label gets the standard one: the editor
    // has always offered the link field as "adds a button".
    const ctaUrl = cfg.ctaUrl ? cleanCtaUrl(renderTokens(cfg.ctaUrl, tokens, encodeURIComponent)) : null;
    const ctaText = ctaUrl ? (String(renderTokens(cfg.ctaText, tokens) || '').trim() || DEFAULT_CTA_TEXT) : null;
    const html = emailShell({
      heading: cfg.heading ? renderTokens(cfg.heading, tokens) : subject,
      body: `<p>${escapeHtml(bodyText).replace(/\n\n+/g, '</p><p>').replace(/\n/g, '<br/>')}</p>`,
      ctaText,
      ctaUrl,
      footer: `Sent by ${escapeHtml(tokens.businessName)} via Ivy.`,
      branding,
    });
    // Workflow emails default to the `marketing` opt-out bucket since
    // they're owner-defined automations. (Future: let workflows specify
    // a per-action category in cfg.notifyType.)
    await sendEmailToClient({
      clientId: client.id,
      type: 'marketing',
      to: client.email,
      subject,
      html,
      replyTo: branding.replyTo,
    });
    return { to: client.email };
  }

  if (action.type === 'send_sms') {
    if (!client?.phone) throw new Error('Client has no phone on file');
    if (!client?.sms_consent_at) throw new Error('Client has not opted in to SMS');
    const body = renderTokens(cfg.body, tokens);
    const out = await sendClientSms({
      phone: client.phone, consentAt: client.sms_consent_at, body,
      workspaceId: workflow.workspace_id,
      // Workflow SMS is marketing-class (nurture / win-back / drip)
      // - gate to 8am-9pm in the workspace's IANA timezone. The cron
      // will retry on its next pass; this isn't ideal exactness (a
      // send queued at 7:55am workspace-local for a workflow that
      // ran at 7am will sit until 8am next-pass) but it keeps us
      // inside TCPA / carrier quiet-hours rules.
      respectQuietHours: true,
    });
    if (!out.ok) {
      if (out.reason === 'quiet-hours') {
        // Don't treat a quiet-hours skip as a failure; the workflow
        // action just no-ops for now and the next cron tick during
        // daylight will retry. (For one-shot workflow runs after a
        // trigger fires once, this means quiet-hour triggers
        // currently skip the SMS - acceptable for nurture cadence.)
        return { to: client.phone, skipped: 'quiet-hours' };
      }
      throw new Error(out.reason || 'SMS send failed');
    }
    return { to: client.phone };
  }

  if (action.type === 'create_task') {
    const title = renderTokens(cfg.title, tokens);
    const notes = renderTokens(cfg.notes || '', tokens);
    const dueDays = Number(cfg.dueInDays);
    if (Number.isFinite(dueDays) && dueDays > 0) {
      await sql`
        INSERT INTO tasks (workspace_id, title, notes, due_date, client_id, source)
        VALUES (
          ${workflow.workspace_id}, ${title}, ${notes || null},
          (CURRENT_DATE + (${dueDays}::int || ' days')::interval)::date,
          ${client?.id || null}, 'workflow'
        )
      `;
    } else {
      await sql`
        INSERT INTO tasks (workspace_id, title, notes, due_date, client_id, source)
        VALUES (
          ${workflow.workspace_id}, ${title}, ${notes || null}, NULL,
          ${client?.id || null}, 'workflow'
        )
      `;
    }
    return { title };
  }

  if (action.type === 'send_document') {
    const tmplId = cfg.templateId;
    if (!tmplId) throw new Error('No document template selected');
    // Pull the template, clone its content into a new document for this
    // client, then SEND it for signing the same way the Documents UI does
    // (shared sendDocumentForSigning: signer row + token + email + thread
    // message). A client with no email on file gets the draft only - the
    // owner can add an address and send from /documents - and the run
    // records why it stopped short.
    //
    // documents columns: name, kind, content_html, file_url, fields,
    // recipient_*. We copy whichever content shape the template uses
    // (written → content_html; pdf → file_url) so both template kinds
    // round-trip cleanly.
    const tmpl = await sql`
      SELECT id, name, kind, content_html, file_url, fields,
             page_count, pdf_blob_pathname, source_pdf_sha256
        FROM documents
       WHERE id = ${tmplId}
         AND workspace_id = ${workflow.workspace_id}
         AND is_template = TRUE
    `;
    if (tmpl.rows.length === 0) throw new Error('Template not found');
    const t = tmpl.rows[0];
    const ins = await sql`
      INSERT INTO documents (
        workspace_id, name, kind, content_html, file_url, fields, status,
        recipient_client_id, recipient_email, recipient_name,
        is_template, page_count, pdf_blob_pathname, source_pdf_sha256, template_id
      ) VALUES (
        ${workflow.workspace_id},
        ${renderTokens(t.name, tokens) + ' - ' + (client?.name || '')},
        ${t.kind || 'written'},
        ${sanitizeDocHtml(t.content_html) || null},
        ${t.file_url || null},
        ${JSON.stringify(t.fields || [])}::jsonb,
        'draft',
        ${client?.id || null},
        ${client?.email || null},
        ${client?.name || null},
        FALSE,
        ${t.page_count || 1}, ${t.pdf_blob_pathname || null}, ${t.source_pdf_sha256 || null}, ${t.id}
      )
      RETURNING *
    `;
    const doc = ins.rows[0];
    const email = (client?.email || '').toString().trim().toLowerCase();
    if (!client?.id || !email) {
      // eslint-disable-next-line no-console
      console.warn(`[workflow ${workflow.id}] send_document: client has no email - left "${doc.name}" as a draft`);
      return { documentId: doc.id, documentStatus: 'draft', skipped: 'no-email' };
    }
    const sent = await sendDocumentForSigning({
      workspaceId: workflow.workspace_id,
      doc,
      recipients: [{ clientId: client.id, name: client.name || email, email }],
      branding,
    });
    // NB: not `status` - runWorkflow spreads this over its own
    // status:'ok' for the action_results entry.
    return {
      documentId: doc.id,
      documentStatus: 'sent',
      to: email,
      ...(sent.emailWarning ? { emailWarning: sent.emailWarning } : {}),
    };
  }

  if (action.type === 'create_invoice') {
    // DRAFT an invoice for the triggering client from the owner's fixed line
    // items. Descriptions support {{tokens}}. NEVER auto-sends — the owner
    // reviews + sends it from Finance (a create_task/send_email step can chase
    // it). This is why auto-billing is safe: nothing leaves without a human.
    if (!client?.id) throw new Error('No client to invoice');
    const items = (Array.isArray(cfg.items) ? cfg.items : []).map((it) => ({
      description: renderTokens(String(it.description || ''), tokens),
      quantity: it.quantity,
      rate: it.rate,
    }));
    const invoice = await createDraftInvoice({
      workspaceId: workflow.workspace_id,
      clientId: client.id,
      clientName: client.name || null,
      clientEmail: client.email || null,
      items,
      taxRate: cfg.taxRate != null ? Number(cfg.taxRate) : null,
      notes: cfg.notes ? renderTokens(String(cfg.notes), tokens) : null,
      dueInDays: cfg.dueInDays != null ? Number(cfg.dueInDays) : 14,
    });
    return { invoiceId: invoice.id, number: invoice.number, status: 'draft' };
  }

  throw new Error('Unknown action type: ' + action.type);
}

// Cron entry point. Walks every workspace's enabled scheduled workflows
// (client_inactive, booking_completed) and fires them for matching
// clients. Called daily from api/cron/workflows.js.
//
// To keep this from running off the rails, we cap to 500 fires per
// invocation. Real-world workspaces won't hit that.
// Resume any waiting workflows whose resume_at has passed. Called by
// the workflows cron alongside evaluateScheduledWorkflows. Each pending
// row resumes execution from next_action_index against the LIVE client
// row (re-read at resume time, scoped to the pending row's workspace),
// so `if_has_tag` / `if_lacks_tag` see tags the owner added during the
// wait and emails go to the client's current address. The snapshot is
// only the fallback for a run that never had a client row. A client
// deleted during the wait ends the run: the pending row is dropped and
// nothing is sent.
// `shardFilter` (on w.workspace_id) is REQUIRED to be consistent with
// evaluateScheduledWorkflows' shard when the cron fans out — otherwise
// two shards would both fetch the same pending run, both runWorkflow it
// (double-send!), and both DELETE it. `prune` gates the >7d cleanup so
// only one shard does it (the others would race a harmless idempotent
// DELETE, but skipping is cleaner).
export async function resumeWaitingWorkflows({ limit = 200, shardFilter = '', prune = true } = {}) {
  const { rows: pending } = await sql.query(
    // p.id AS pending_id: p and w both have an `id` column and the driver
    // keeps the LAST duplicate, so a bare row.id would be the WORKFLOW id,
    // making the cleanup DELETE below match zero pending rows → the run
    // re-fires every cron tick for 7 days. Alias it so it survives.
    `SELECT p.*, w.*, p.id AS pending_id FROM workflow_pending_runs p
     JOIN workflows w ON w.id = p.workflow_id
     WHERE p.resume_at <= NOW()
       AND w.enabled = TRUE
       ${shardFilter}
     ORDER BY p.resume_at ASC
     LIMIT ${Math.max(1, Math.min(500, limit))}`,
  );
  let resumed = 0;
  for (const row of pending) {
    // One resume per waiting run: two scheduler runs that overlap both
    // read the same row above. The second one finds the lease held and
    // leaves the row to the first.
    const leaseKey = `pending:${row.pending_id}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await takeRunLease(leaseKey))) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      if (await resumeOne(row)) resumed++;
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await releaseRunLease(leaseKey);
    }
  }
  await pruneWaitingRuns(prune);
  return { resumed };
}

// Resumes one waiting run (its lease is held by the caller). true when it
// ran to the end and its row was removed.
async function resumeOne(row) {
  // Re-read under the lease: the run that held it a moment ago may have
  // finished and removed the row since the list above was read.
  const still = await sql`SELECT 1 FROM workflow_pending_runs WHERE id = ${row.pending_id}`;
  if (still.rows.length === 0) return false;
  {
    // The row carries its automation's columns too (the list is a JOIN):
    // rebuild the workflow object
    // from the row. workflows columns: id, workspace_id, name, ...,
    // actions, trigger_type, etc.
    const workflow = {
      id:             row.workflow_id,
      workspace_id:   row.workspace_id,
      name:           row.name,
      trigger_type:   row.trigger_type,
      trigger_config: row.trigger_config,
      actions:        row.actions,
      enabled:        row.enabled,
    };
    const snapshot = row.client_snapshot || {};
    let client = snapshot;
    // p.client_id is ON DELETE SET NULL, so a client deleted mid-wait
    // shows up as a null client_id with an id still in the snapshot.
    const clientId = row.client_id || snapshot.id || null;
    if (clientId) {
      const live = await sql`
        SELECT * FROM clients
         WHERE id = ${clientId} AND workspace_id = ${row.workspace_id}
         LIMIT 1
      `.catch(() => ({ rows: [] }));
      if (live.rows.length === 0) {
        // eslint-disable-next-line no-console
        console.warn(`[resumeWaitingWorkflows] pending=${row.pending_id} client ${clientId} no longer exists - dropping run`);
        await sql`DELETE FROM workflow_pending_runs WHERE id = ${row.pending_id}`.catch(() => {});
        return false;
      }
      client = live.rows[0];
    }
    try {
      await runWorkflow({
        workflow,
        client,
        context: row.context || {},
        startIndex: row.next_action_index || 0,
        isResume: true,
      });
      await sql`DELETE FROM workflow_pending_runs WHERE id = ${row.pending_id}`;
      return true;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[resumeWaitingWorkflows] pending=${row.pending_id} failed:`, err.message);
      // Leave the row in place; next cron pass retries. Auto-prune
      // happens at the end of every run.
      return false;
    }
  }
}

async function pruneWaitingRuns(prune) {
  // Auto-prune pending rows that have been stuck for >7 days. These
  // are workflows that hit a permanent error (deleted action template,
  // missing recipient, etc.) and would otherwise re-fail forever every
  // cron tick. The owner can rebuild a fresh workflow if they care.
  // Logs a count so a sudden spike is visible in operational logs.
  // Global cleanup — run by exactly one shard (prune=true) so a fan-out
  // doesn't have N shards race the same DELETE.
  if (prune) {
    try {
      const pruned = await sql`
        DELETE FROM workflow_pending_runs
        WHERE resume_at <= NOW() - INTERVAL '7 days'
        RETURNING id
      `;
      if (pruned.rows.length > 0) {
        console.warn(`[resumeWaitingWorkflows] pruned ${pruned.rows.length} stale pending runs (>7d)`);
      }
    } catch (pruneErr) {
      console.error('[resumeWaitingWorkflows] prune failed:', pruneErr.message);
    }
    // Leases whose run was cut off before it could remove its own.
    await sql`DELETE FROM workflow_run_leases WHERE expires_at < NOW() - INTERVAL '1 day'`.catch(() => {});
  }
}

// Evaluate every enabled time-based workflow. Two scaling concerns the
// previous shape got wrong:
//
//   1. STARVATION. It passed each workflow a SHARED, decrementing budget
//      (`limit - total`), so the first workflow in created_at order with
//      many matches could consume the entire 500-fire budget and every
//      later workflow got zero that tick — forever, since the daily
//      dedupe means workflow #1 re-presents its batch every run. Now
//      each workflow gets its OWN fixed `perWorkflowCap` (inner-capped
//      at 100 by the per-trigger queries), so no single workflow can
//      starve the rest.
//
//   2. HARD GLOBAL CAP. A flat 500-fire ceiling silently skipped
//      workflows past it at scale. Now the outer loop is deadline-driven
//      (stops near the function timeout) instead of count-capped, and
//      `shardFilter` lets the cron fan out across N concurrent entries
//      keyed on workspace_id hash.
export async function evaluateScheduledWorkflows({
  shardFilter = '', deadline = Infinity, perWorkflowCap = 200,
} = {}) {
  const { rows: workflows } = await sql.query(
    `SELECT * FROM workflows
      WHERE enabled = TRUE
        AND trigger_type IN ('client_inactive', 'booking_completed')
        ${shardFilter}
      ORDER BY created_at ASC`,
  );
  let total = 0;
  let evaluated = 0;
  for (const wf of workflows) {
    if (Date.now() >= deadline) break;
    // eslint-disable-next-line no-await-in-loop
    const fired = await evaluateScheduledForWorkflow(wf, perWorkflowCap);
    total += fired;
    evaluated += 1;
  }
  return { fired: total, evaluated, workflows: workflows.length };
}

async function evaluateScheduledForWorkflow(wf, remaining) {
  const cfg = wf.trigger_config || {};
  const days = Number(cfg.daysInactive ?? cfg.daysAfter ?? 30);

  if (wf.trigger_type === 'client_inactive') {
    // Active clients whose most-recent non-cancelled booking crossed the
    // N-day threshold within the last few days, EXCLUDING clients whose
    // current inactivity episode already fired (any run of this workflow
    // after their last booking). One fire per episode, like before, but:
    //   - the catch-up window means a missed cron day (or >LIMIT overflow,
    //     because fired clients drop out of the match) doesn't lose the
    //     episode forever, which the old exact-day `=` did;
    //   - the NOT EXISTS is the episode guard, so the widened window
    //     can't re-send daily (the old bug the exact-day form fixed).
    // If the client books again and later goes quiet, MAX(b.date) moves
    // past the last run row and a fresh episode fires.
    const CATCHUP_DAYS = 3;
    const { rows: clients } = await sql`
      SELECT c.*, MAX(b.date) AS last_booking
        FROM clients c
        LEFT JOIN bookings b
          ON b.client_id = c.id AND b.cancelled_at IS NULL
       WHERE c.workspace_id = ${wf.workspace_id}
         AND c.stage = 'active'
       GROUP BY c.id
       HAVING MAX(b.date) IS NOT NULL
          AND MAX(b.date) <= (CURRENT_DATE - (${days}::int || ' days')::interval)::date
          AND MAX(b.date) >  (CURRENT_DATE - ((${days}::int + ${CATCHUP_DAYS}) || ' days')::interval)::date
          AND NOT EXISTS (
            SELECT 1 FROM workflow_runs wr
             WHERE wr.workflow_id = ${wf.id}
               AND wr.client_id = c.id
               AND (wr.triggered_at AT TIME ZONE 'UTC')::date > MAX(b.date)
          )
       ORDER BY MAX(b.date) ASC
       LIMIT ${Math.max(1, Math.min(100, remaining))}
    `;
    return runWithConcurrency(clients, 10, async (c) => {
      const out = await runWorkflow({
        workflow: wf, client: c,
        context: { lastBooking: c.last_booking, daysInactive: days },
      });
      return out.status !== 'skipped' ? 1 : 0;
    });
  }

  if (wf.trigger_type === 'booking_completed') {
    // Bookings with an occurrence COMPLETED at least N days ago that this
    // workflow hasn't fired for yet. We key on completion_log entries -
    // NOT b.date - so a recurring series fires per completed occurrence.
    //
    // The old form matched only completion_log ? (CURRENT_DATE - N): one
    // missed cron day, or an owner marking Tuesday's session complete on
    // Thursday, and the follow-up never went. Now every occurrence whose
    // target day (occurrence + N) has passed is a candidate, bounded by:
    //   • NOT EXISTS a run for this (workflow, booking, occurrence) - the
    //     same key runWorkflow dedupes on, so each occurrence fires once;
    //   • a catch-up window: the target day fell within the last
    //     CATCHUP_DAYS, OR the completion itself was logged within that
    //     window (the late "mark complete" case, by completedAt);
    //   • the target day is on/after the workflow was created, so a new
    //     "2 days after" workflow doesn't thank last month's sessions.
    // completion_log keys are validated YYYY-MM-DD on write; the regex
    // guards the ::date cast against anything older. completedAt is only
    // cast when it looks like an ISO timestamp (CASE short-circuits).
    const CATCHUP_DAYS = 7;
    const { rows: bookings } = await sql`
      SELECT b.*, c.id AS c_id, c.name AS c_name, c.email AS c_email,
             c.phone AS c_phone, c.sms_consent_at AS c_sms_consent_at,
             c.tags AS c_tags,
             occ.key AS occurrence_date
        FROM bookings b
        JOIN LATERAL jsonb_each(COALESCE(b.completion_log, '{}'::jsonb)) AS occ(key, val) ON TRUE
        LEFT JOIN clients c ON c.id = b.client_id
       WHERE b.workspace_id = ${wf.workspace_id}
         AND b.cancelled_at IS NULL
         AND b.no_show_at IS NULL
         AND occ.key ~ '^\\d{4}-\\d{2}-\\d{2}$'
         AND (occ.key::date + ${days}::int) <= CURRENT_DATE
         AND (occ.key::date + ${days}::int) >= ${wf.created_at}::timestamptz::date
         AND (
           (occ.key::date + ${days}::int) >= CURRENT_DATE - ${CATCHUP_DAYS}::int
           OR CASE WHEN (occ.val->>'completedAt') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                   THEN (occ.val->>'completedAt')::timestamptz >= NOW() - (${CATCHUP_DAYS}::int || ' days')::interval
                   ELSE FALSE END
         )
         AND NOT EXISTS (
           SELECT 1 FROM workflow_runs wr
            WHERE wr.workflow_id = ${wf.id}
              AND wr.context->>'bookingId' = b.id::text
              AND (wr.context->>'occurrenceDate' = occ.key
                   OR wr.context->>'occurrenceDate' IS NULL)
         )
       ORDER BY occ.key ASC
       LIMIT ${Math.max(1, Math.min(100, remaining))}
    `;
    return runWithConcurrency(bookings, 10, async (b) => {
      const client = {
        id: b.c_id, name: b.c_name, email: b.c_email,
        phone: b.c_phone, sms_consent_at: b.c_sms_consent_at,
        tags: Array.isArray(b.c_tags) ? b.c_tags : [],
      };
      const out = await runWorkflow({
        workflow: wf, client,
        context: {
          bookingId: b.id,
          bookingDate: b.occurrence_date,
          occurrenceDate: b.occurrence_date,
          daysAfter: days,
        },
      });
      return out.status !== 'skipped' ? 1 : 0;
    });
  }

  return 0;
}

// Run `fn(item)` over `items` with at most `concurrency` in flight at
// a time. Returns the total of all numeric resolves (used here to
// count "fired" actions). Failures inside `fn` are swallowed and
// counted as zero - workflows should not abort each other.
//
// Concurrency = 10 is a sweet spot for our load: it gives ~10x the
// throughput of serial without hitting Resend's 2 req/sec free-tier
// burst limit (most workflow actions are 1 email + 1 DB write per
// client; the email send dominates and Resend itself queues bursts).
async function runWithConcurrency(items, concurrency, fn) {
  let cursor = 0;
  let total = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      try {
        total += (await fn(items[i])) || 0;
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[workflows] item failed:', err.message);
      }
    }
  });
  await Promise.all(workers);
  return total;
}

export function serializeWorkflow(row, lastRunSummary) {
  if (!row) return null;
  return {
    id:             row.id,
    name:           row.name,
    description:    row.description || null,
    triggerType:    row.trigger_type,
    triggerConfig:  row.trigger_config || {},
    actions:        Array.isArray(row.actions) ? row.actions : [],
    enabled:        !!row.enabled,
    lastRunAt:      row.last_run_at,
    lastRunSummary: lastRunSummary || null,
    createdAt:      row.created_at,
    updatedAt:      row.updated_at,
  };
}
