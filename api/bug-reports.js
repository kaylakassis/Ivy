// POST /api/bug-reports   body: { title, body?, severity?, url?, viewport?, appVersion? }
//
// User-side "Report a bug" submission. Captures the description from
// the user plus context (URL they were on, browser, viewport, app
// version) so the super-admin can triage without ping-ponging
// "what page were you on?" emails. user_email is denormalized at
// write time so a future account-delete leaves the report's
// identification intact for follow-up.
//
// On submit we also fire-and-forget a notification email to every
// configured super-admin (SUPER_ADMIN_EMAIL)
// so a fresh report doesn't require manually refreshing /admin/bugs.
//
// Admin reads happen at /api/admin/bug-reports.
import { sql } from './_lib/db.js';
import { requireUser } from './_lib/auth.js';
import { readBody } from './_lib/body.js';
import { enforce, getClientIp } from './_lib/rate-limit.js';
import { requireSameOrigin } from './_lib/security.js';
import { sendEmail, emailShell } from './_lib/email.js';
import { superAdminEmails } from './_lib/admin.js';
import { appUrl } from './_lib/tokens.js';
import { badRequest, created, methodNotAllowed, serverError } from './_lib/json.js';

const VALID_SEVERITY = new Set(['info', 'minor', 'major', 'critical']);

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;

    // Per-user spam guard. 20 reports/hour is generous for a real beta
    // tester chasing a flaky bug + tight enough to stop a stuck client
    // from carpet-bombing the inbox.
    const blocked = await enforce(req, res, [
      { key: `bug:user:${user.id}`, max: 20, windowSeconds: 60 * 60 },
      { key: `bug:ip:${getClientIp(req)}`, max: 30, windowSeconds: 60 * 60 },
    ]);
    if (blocked) return;

    const body = await readBody(req);
    const title = String(body.title || '').trim().slice(0, 200);
    if (!title) return badRequest(res, 'Title is required');
    const descBody = body.body ? String(body.body).slice(0, 4000) : null;
    const severity = VALID_SEVERITY.has(body.severity) ? body.severity : 'minor';
    const url = reportedPage(body.url);
    const viewport = body.viewport ? String(body.viewport).slice(0, 32) : null;
    const appVersion = body.appVersion ? String(body.appVersion).slice(0, 64) : null;
    const userAgent = req.headers?.['user-agent']?.toString().slice(0, 500) || null;

    // Best-effort workspace lookup - non-owner users (clients) hit
    // this endpoint too, in which case workspace_id stays null.
    let workspaceId = null;
    try {
      const ws = await sql`SELECT id FROM workspaces WHERE owner_id = ${user.id} ORDER BY created_at ASC, id ASC LIMIT 1`;
      workspaceId = ws.rows[0]?.id || null;
    } catch { /* ignore */ }

    const ins = await sql`
      INSERT INTO bug_reports (
        user_id, user_email, workspace_id, url, title, body,
        severity, user_agent, viewport, app_version
      ) VALUES (
        ${user.id}, ${user.email}, ${workspaceId},
        ${url}, ${title}, ${descBody},
        ${severity}, ${userAgent}, ${viewport}, ${appVersion}
      )
      RETURNING id, created_at
    `;

    // Fire-and-forget super-admin email so a new bug doesn't require
    // refreshing /admin/bugs to spot. Never blocks the 201.
    notifyAdminOfBug({
      id: ins.rows[0].id, severity, title, body: descBody, url,
      reporterEmail: user.email, viewport, appVersion, userAgent,
    }).catch((e) => {
      console.warn('[bug-reports] admin notify failed:', e.message);
    });

    return created(res, { id: ins.rows[0].id, createdAt: ins.rows[0].created_at });
  } catch (err) {
    return serverError(res, err);
  }
}

// The "page" a report came from is whatever the sender says it is, and it
// is put in front of operators as a link (the email below, and the Admin
// screen). So it is kept only when it is a page of Ivy itself: an https
// address on Ivy's own domain, or the address the phone app runs on
// (which is not a web page and is never made a link). Anything else, a
// stranger's website included, is dropped. Exported for tests.
const OWN_WEB_HOSTS = new Set(['joinivy.ai', 'www.joinivy.ai']);
const APP_ORIGINS = new Set(['capacitor://localhost', 'https://localhost', 'http://localhost']);
function parsePage(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return new URL(raw.trim().slice(0, 500)); } catch { return null; }
}
export function isOwnWebPage(raw) {
  const u = parsePage(raw);
  if (!u || u.protocol !== 'https:' || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (OWN_WEB_HOSTS.has(host)) return true;
  try { return host === new URL(appUrl()).hostname.toLowerCase() && host !== 'localhost'; } catch { return false; }
}
export function reportedPage(raw) {
  const u = parsePage(raw);
  if (!u) return null;
  if (isOwnWebPage(raw)) return u.toString().slice(0, 500);
  if (!u.username && !u.password && APP_ORIGINS.has(`${u.protocol}//${u.host}`)) return u.toString().slice(0, 500);
  return null;
}

// The operators are whoever is on SUPER_ADMIN_EMAIL right now (already
// lowercased and deduplicated). Accounts labelled user_type='super_admin'
// used to be added as well; that label outlives being taken off the list
// (api/_lib/admin.js), so a former operator kept receiving these reports.
async function resolveAdminRecipients() {
  const listed = Array.from(superAdminEmails());
  if (listed.length > 0) return listed;
  // No list configured at all: the label is then the only way an operator
  // was ever named (api/_lib/admin.js noAllowlistConfigured), so they
  // keep getting the reports.
  try {
    const r = await sql`SELECT email FROM users WHERE user_type = 'super_admin' AND deleted_at IS NULL`;
    return Array.from(new Set(r.rows.map((x) => String(x.email || '').toLowerCase().trim()).filter(Boolean)));
  } catch { return []; }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function notifyAdminOfBug({ id, severity, title, body, url, reporterEmail, viewport, appVersion, userAgent }) {
  const to = await resolveAdminRecipients();
  if (to.length === 0) return;
  const sevLabel = severity.toUpperCase();
  const sevColor = severity === 'critical' ? '#FF5C5C'
    : severity === 'major' ? '#FFA040'
    : severity === 'minor' ? '#5CC98E' : '#93A3A0';
  const detailRows = [
    ['Severity',    `<span style="color:${sevColor};font-weight:600;">${escapeHtml(sevLabel)}</span>`],
    ['Reporter',    escapeHtml(reporterEmail || '(unknown)')],
    // A link only when it is a page of Ivy itself; the app's own address
    // (not a web page) is shown as plain text.
    ['Page',        url ? (isOwnWebPage(url) ? `<a href="${escapeHtml(url)}" style="color:#5CC98E;text-decoration:underline;">${escapeHtml(url)}</a>` : escapeHtml(url)) : '(not provided)'],
    ['Viewport',    escapeHtml(viewport || '(not provided)')],
    ['App version', escapeHtml(appVersion || '(not provided)')],
    ['User agent',  escapeHtml((userAgent || '').slice(0, 200)) || '(not provided)'],
  ].map(([k, v]) => `<tr><td style="color:#93A3A0;padding:4px 16px 4px 0;vertical-align:top;white-space:nowrap;">${k}</td><td style="color:#ECF0F1;padding:4px 0;">${v}</td></tr>`).join('');

  const html = emailShell({
    heading: `New bug report: ${title}`,
    preheader: `${sevLabel} severity, from ${reporterEmail || 'an Ivy user'}.`,
    body: `<p>A new bug report just came in.</p>
      ${body ? `<blockquote style="margin:14px 0;padding:12px 16px;border-left:3px solid #5CC98E;background:#0B4136;border-radius:6px;font-size:14px;line-height:1.55;color:#ECF0F1;white-space:pre-wrap;">${escapeHtml(body)}</blockquote>` : '<p style="color:#93A3A0;">(no description provided)</p>'}
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0 6px;font-size:13px;line-height:1.7;">${detailRows}</table>`,
    ctaText: 'Open in admin',
    ctaUrl: `${appUrl()}/admin?tab=bugs`,
    footer: `You're getting this because your email is on SUPER_ADMIN_EMAIL.<br/>Ivy`,
  });
  await sendEmail({
    to,
    subject: `[Bug · ${sevLabel}] ${title}`,
    html,
    replyTo: reporterEmail || undefined,
  });
}
