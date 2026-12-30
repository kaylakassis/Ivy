// Resend wrapper. Sends transactional email (verification, password reset).
// Env:
//   RESEND_API_KEY (required)
//   EMAIL_FROM     (defaults to onboarding@resend.dev - Resend's sandbox.
//                   Works for sending to your own verified-on-Resend email
//                   only. Replace once you've verified your own domain in
//                   Resend dashboard.)
//   EMAIL_REPLY_TO (optional - where replies should route)
//
// Production setup once you have a domain:
//   1. Add your domain in https://resend.com/domains and finish the DNS
//      records they list (SPF, DKIM, DMARC). Status must read "Verified".
//   2. Set EMAIL_FROM='Ivy <noreply@your-domain.com>' in Vercel envs.
//   3. Set EMAIL_REPLY_TO='support@your-domain.com'.
//   4. Hit /account → Admin → "Check email-domain status" to confirm
//      Resend reports the domain as verified.
import { userAllowsEmail, clientAllowsEmail, clientAllowsEmailByAddress, CRITICAL_EMAIL_TYPES, EMAIL_NOTIFY_TYPES } from './notificationPrefs.js';
import { tryConsumeQuota, dailyCapsFor, INBOUND_NOTICE_EMAIL_CAP_PER_DAY } from './usageCounters.js';
import { unsubscribeUrlFor } from './unsubscribeToken.js';
import { sql } from './db.js';

import { ivyPostalAddress } from './postalAddress.js';
// The Ivy logo at the top of Ivy's own emails (not on a business's branded
// emails, which show that business's logo or name). Always the production
// address: a mail client has to be able to load it.
export const IVY_EMAIL_LOGO_URL = 'https://www.joinivy.ai/email-logo.png';

const RESEND_URL = 'https://api.resend.com/emails';

// Resend's per-account rate limit is 10 requests/sec on Pro and below. A
// cron that loops sendEmail() in a tight inner loop will trip 429s well
// before that ceiling because bursts come faster than Resend admits.
// This in-process token bucket spaces sends ~125ms apart (≈8/sec sustained)
// to stay under the ceiling without throwing away throughput. Each
// serverless function invocation has its own bucket - which is fine, since
// the crons that drive heavy volume are the only callers issuing tight
// loops and they run one at a time.
const MIN_INTERVAL_MS = 125;
// How often, and for how long at most, a send waits when the provider
// answers 429 (see sendEmail).
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_MAX_WAIT_MS = 2500;
let lastSendAt = 0;
async function throttle() {
  const now = Date.now();
  const wait = lastSendAt + MIN_INTERVAL_MS - now;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastSendAt = Date.now();
}

function fromAddress() {
  return process.env.EMAIL_FROM || 'Ivy <onboarding@resend.dev>';
}

function replyToAddress() {
  return process.env.EMAIL_REPLY_TO || null;
}

// Reports the email-sending posture so handlers (notably /auth/signup)
// can surface a banner when the operator hasn't moved off the Resend
// sandbox yet. 'sandbox' = onboarding@resend.dev / no EMAIL_FROM,
// which only delivers to the Resend account-owner's verified address.
// 'unconfigured' = no RESEND_API_KEY at all; emails will throw.
export function emailSendingMode() {
  if (!process.env.RESEND_API_KEY) return 'unconfigured';
  if (!process.env.EMAIL_FROM || fromDomain() === 'resend.dev') return 'sandbox';
  return 'production';
}

function fromDomain() {
  // Pull "user@domain.tld" out of either bare or "Name <addr>" form.
  const raw = fromAddress();
  const m = raw.match(/<([^>]+)>/) || [null, raw];
  return (m[1] || '').split('@').pop()?.toLowerCase().trim();
}

let _warnedSandbox = false;
function warnIfSandbox() {
  // Light warning so the operator notices in function logs that they're
  // on the resend.dev sandbox, but DON'T block the send - Resend's
  // sandbox does deliver to verified Resend-account addresses, which
  // is enough to test signup-verification flows in production before a
  // custom domain is ready.
  if (_warnedSandbox) return;
  if (!process.env.EMAIL_FROM || fromDomain() === 'resend.dev') {
    console.warn('[email] EMAIL_FROM not set (or resend.dev). Resend will only deliver to your own verified Resend-account address. Set EMAIL_FROM to a verified custom-domain sender for full delivery.');
    _warnedSandbox = true;
  }
}

// For log lines: "j***@example.com". Operators can still tell which
// domain bounced without the full address sitting in the logs.
export function redactEmail(addr) {
  const a = String(addr || '');
  const at = a.indexOf('@');
  if (at < 1) return a ? '***' : '';
  return `${a[0]}***${a.slice(at)}`;
}

export async function sendEmail({ to, subject, html, text, replyTo, headers, attachments, unsubscribeUrl, unsubscribeAllUrl, prefsUrl, timeoutMs = 8000 }) {
  // HARD STOP for deleted accounts. Deletion mangles the address to
  // user+deleted-<id>@domain to free it for re-signup - but Gmail-style
  // plus-addressing still DELIVERS that to the original inbox. Every
  // sender should also filter deleted users at the query level; this is
  // the belt-and-braces guarantee that no path can email a deleted
  // account, present or future.
  if (/\+deleted-[0-9a-f][0-9a-f-]*@/i.test(String(to || ''))) {
    console.warn('[email] refusing send to deleted-account address');
    return { ok: false, skipped: 'deleted-account-address' };
  }
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY not set');
  warnIfSandbox();
  // Pace sustained loops to stay under Resend's 10/sec ceiling. Single
  // sends pay no real cost (the bucket only blocks if you've just sent
  // one); cron tight-loops space out automatically.
  await throttle();

  // Inject a visible "Unsubscribe / Manage preferences" link near the
  // bottom of every prefs-aware send. The List-Unsubscribe HEADER is
  // what Gmail / Apple Mail surface as a one-click inbox button, but a
  // chunk of clients (older Outlook, Yahoo on some platforms) don't
  // render it — recipients there need a clickable link in the body or
  // they have no opt-out at all. Done at send-time so we don't have to
  // thread unsubscribeUrl through every emailShell call site.
  const finalHtml = unsubscribeUrl ? injectUnsubFooter(html, unsubscribeUrl, unsubscribeAllUrl, prefsUrl) : html;
  const body = {
    from: fromAddress(),
    to: Array.isArray(to) ? to : [to],
    subject,
    html: finalHtml,
    text: text || stripHtml(finalHtml),
  };

  // Reply-To: explicit override > env default > skip.
  const reply = replyTo || replyToAddress();
  if (reply) body.reply_to = reply;

  // Optional file attachments. Resend expects
  // [{ filename, content: <base64 string>, content_type? }]. We accept the
  // camelCase `contentType` for convenience and map it through.
  if (Array.isArray(attachments) && attachments.length) {
    body.attachments = attachments.map((a) => ({
      filename: a.filename,
      content: a.content,
      ...(a.contentType || a.content_type ? { content_type: a.contentType || a.content_type } : {}),
    }));
  }

  // List-Unsubscribe headers. Gmail bumps senders that don't expose a
  // one-click unsubscribe (RFC 8058, mandatory for 5K+/day senders since
  // 2024). When the caller has minted a per-recipient signed URL
  // (sendEmailToUser / sendEmailToClient etc.), use it — the /api/unsubscribe
  // endpoint handles POST one-click and applies the opt-out without
  // requiring login. Fall back to the generic prefs page + mailto for
  // bare sendEmail() callers (system-critical, no recipient lookup
  // possible) so the header is never missing.
  //
  // List-Unsubscribe-Post is only sent with a signed URL: RFC 8058 says
  // the one-click POST must actually unsubscribe, and the generic prefs
  // page cannot (it needs a login), so advertising one-click there would
  // be a button that silently does nothing.
  const httpsUnsub = unsubscribeUrl
    || prefsUrl
    || `${process.env.APP_URL || 'https://joinivy.ai'}/account?tab=notifications`;
  const mailtoUnsub = `mailto:${replyToAddress() || 'hello@joinivy.ai'}?subject=unsubscribe`;
  const defaultHeaders = {
    'List-Unsubscribe': `<${httpsUnsub}>, <${mailtoUnsub}>`,
    ...(unsubscribeUrl ? { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {}),
  };
  body.headers = { ...defaultHeaders, ...(headers && typeof headers === 'object' ? headers : {}) };

  // Hard cap each Resend call so a hung connection can't drag the
  // surrounding serverless function over its budget. Resend usually
  // responds in 200-1500ms; 8s is generous and still well below the
  // signup function's 30s ceiling.
  const post = async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(RESEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(`Resend timed out after ${timeoutMs}ms - request never completed.`);
      }
      throw err;
    } finally {
      clearTimeout(t);
    }
  };
  // "Too many requests" (429) means the provider did not take the email at
  // all, so sending it again cannot duplicate it. The spacing above keeps
  // ONE job under the provider's per-second limit, but the limit is for the
  // whole account: a reminder batch, a weekly batch and people using the app
  // can overlap. Wait as long as the provider asks (capped) and try again,
  // twice, before giving up - otherwise that email is simply lost.
  let res = await post();
  for (let attempt = 1; res.status === 429 && attempt <= RATE_LIMIT_RETRIES; attempt++) {
    const asked = Number(res.headers?.get?.('retry-after'));
    const waitMs = Math.min(RATE_LIMIT_MAX_WAIT_MS, Number.isFinite(asked) && asked > 0 ? asked * 1000 : 600 * attempt);
    await new Promise((r) => setTimeout(r, waitMs));
    res = await post();
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    // Re-shape the most common Resend errors into something an operator
    // can act on directly. Surfaces in /admin → Send test email.
    if (res.status === 403 && /domain.*not.*verified|verify.*domain/i.test(detail)) {
      throw new Error(
        `Resend rejected: domain not verified. Add ${fromDomain()} at https://resend.com/domains and finish the DNS records. Until then, EMAIL_FROM='Ivy <onboarding@resend.dev>' will only deliver to your own verified Resend-account address.`,
      );
    }
    if (res.status === 422) {
      throw new Error(`Resend 422 (validation): ${detail.slice(0, 240)}`);
    }
    throw new Error(`Resend ${res.status}: ${detail.slice(0, 240)}`);
  }
  return res.json();
}

// Markup → readable text (plain-text part, inbox preheader). Entities are
// decoded in ONE pass so "&amp;lt;" becomes "&lt;", never "<"; callers
// that put the result back into HTML escape it again.
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return s.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]+);/gi, (m, e) => {
    if (e[0] !== '#') return NAMED_ENTITIES[e.toLowerCase()] ?? m;
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return Number.isInteger(n) && n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : m;
  });
}
function stripHtml(s = '') {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// Append a small "Unsubscribe · Manage preferences" line just before
// </body> so every prefs-aware send carries a visible opt-out, regardless
// of which call site rendered the body. If the body is not a full HTML
// document, we tack it on the end. Idempotent on the marker so a
// double-call (test wrappers, retries) doesn't double-print the line.
const UNSUB_MARKER = 'data-ivy-unsub="1"';
function injectUnsubFooter(html, unsubscribeUrl, unsubscribeAllUrl, prefsUrlIn) {
  if (!html || typeof html !== 'string') return html;
  if (html.includes(UNSUB_MARKER)) return html;
  const prefsUrl = prefsUrlIn || `${process.env.APP_URL || 'https://joinivy.ai'}/account?tab=notifications`;
  const allLink = unsubscribeAllUrl && unsubscribeAllUrl !== unsubscribeUrl
    ? `&nbsp;·&nbsp;<a href="${unsubscribeAllUrl}" style="color:#93A3A0;text-decoration:underline;">Unsubscribe from all emails</a>`
    : '';
  const block = `<div ${UNSUB_MARKER} style="margin:18px auto 0;max-width:600px;text-align:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Inter',Helvetica,Arial,sans-serif;font-size:11px;color:#93A3A0;line-height:1.5;">
    <a href="${unsubscribeUrl}" style="color:#93A3A0;text-decoration:underline;">Unsubscribe</a>${allLink}
    &nbsp;·&nbsp;
    <a href="${prefsUrl}" style="color:#93A3A0;text-decoration:underline;">Manage email preferences</a>
  </div>`;
  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, `${block}</body>`);
  return html + block;
}

// ─────────────────────────────────────────────────────────────────────
// Branded email shell
// ─────────────────────────────────────────────────────────────────────
//
// Visual goal: match the Ivy app's "bold" (dark) theme so every
// transactional email - verification, password reset, invoice, booking
// confirmation, doc signing, message reply - feels native to the
// product. Uses the same palette as src/styles/tokens.css `.dir-bold`:
// near-black background, lime-green accent, off-white body text.
//
// Why every CSS rule lives inline (not <style>):
//   Gmail strips <style> in the message body for many client versions,
//   Outlook 2007-2019 ignores almost all <style>, and Yahoo/AOL behave
//   inconsistently. Inline styles render in every client we care about
//   without needing to maintain two parallel versions.
//
// Layout uses tables instead of divs for the same reason: Outlook on
// Windows still uses the Word HTML rendering engine, which silently
// breaks margin/padding on block elements outside of <td>.
//
// Dark by default - the meta `color-scheme: dark only` tells Apple
// Mail / Gmail / Outlook NOT to auto-adjust contrast, which is what
// was dimming our intentionally-bright text to grey. The clients that
// don't honor it just render the inline styles as-is, which is
// already the dark theme.
//
// Optional `branding` ({ businessName, logoUrl, accentColor, emailSignature })
// applies the workspace owner's chosen presentation. accentColor (if
// set) overrides the default green; we compute a contrasting ink color
// for button text via relative-luminance.
// `heading` is plain text and is escaped here - pass it raw.
export function emailShell({ heading, body, ctaText, ctaUrl, footer, branding, preheader, unsubscribeUrl, showMailingAddress = false }) {
  // Brand tokens - the Ivy green palette the website uses (site/Chrome.jsx). Hard-coded
  // because email clients can't read CSS variables.
  const C = {
    page:         '#012B24',
    surface:      '#04352D',
    surface2:     '#0B4136',
    border:       '#164B3F',
    borderStrong: '#276353',
    fg:           '#ECF0F1',
    fg2:          '#C5D1CE',
    muted:        '#93A3A0',
    muted2:       '#7F8C8D',
  };
  const accent = sanitizeColor(branding?.accentColor) || '#5CC98E';
  const accentInk = pickAccentInk(accent);
  const businessName = (branding?.businessName || '').trim();
  const logoUrl = sanitizeUrl(branding?.logoUrl);
  const sig = (branding?.emailSignature || '').trim();
  // Brand font: the mail-safe stack for the owner's chosen invoice font.
  const brandStack = typeof branding?.fontStack === 'string' && /^[\w\s,'"-]+$/.test(branding.fontStack) ? branding.fontStack : null;
  const fontDisplay = brandStack || `'Neue Haas Grotesk Display','Neue Haas Grotesk Text','Helvetica Neue',Helvetica,Arial,sans-serif`;
  const fontSans    = brandStack || `'Neue Haas Grotesk Text','Helvetica Neue',Helvetica,Arial,sans-serif`;

  // Letterhead: logo > business name > Ivy wordmark. The "Business
  // OS" tag is dropped when a workspace is branded so the recipient
  // sees the actual business as the sender.
  const headerLeft = logoUrl
    ? `<img src="${logoUrl}" alt="${escapeAttr(businessName || 'Logo')}"
         style="max-height:36px;max-width:180px;width:auto;height:auto;display:block;border:0;"/>`
    : (businessName
       ? `<div style="font-family:${fontDisplay};font-size:22px;letter-spacing:-0.02em;font-weight:500;color:${C.fg};line-height:1;">${escapeText(businessName)}</div>`
       : `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
            <td style="padding:0 10px 0 0;vertical-align:middle;"><img src="${IVY_EMAIL_LOGO_URL}" width="32" height="32" alt="Ivy"
              style="display:block;width:32px;height:32px;border:1px solid rgba(255,255,255,0.14);border-radius:8px;"/></td>
            <td style="vertical-align:middle;font-family:${fontDisplay};font-size:21px;letter-spacing:-0.02em;font-weight:600;color:${C.fg};line-height:1;">Ivy</td>
          </tr></table>`);

  const headerRight = businessName
    ? '' // workspaces don't show "Business OS" tag; their name IS the brand
    : `<div style="font-size:10px;letter-spacing:0.14em;text-transform:uppercase;font-weight:700;color:${C.muted};text-align:right;">All-in-one for solopreneurs</div>`;

  // CTA button. Bulletproof double-table pattern so Outlook + Gmail +
  // Apple Mail all render the same pill.
  const cta = ctaText && ctaUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 4px;">
         <tr>
           <td align="center" bgcolor="${accent}"
               style="border-radius:10px;background:${accent};">
             <a href="${hrefAttr(ctaUrl)}"
                style="display:inline-block;padding:14px 28px;font-family:${fontSans};font-size:14.5px;font-weight:600;color:${accentInk};text-decoration:none;border-radius:10px;letter-spacing:-0.005em;line-height:1;">
               ${escapeText(ctaText)}
             </a>
           </td>
         </tr>
       </table>
       <div style="font-size:11.5px;color:${C.muted};line-height:1.55;margin-top:14px;">
         Trouble with the button? Paste this link into your browser:
       </div>
       <div style="font-size:11.5px;color:${C.fg2};line-height:1.55;word-break:break-all;margin-top:2px;">
         <a href="${hrefAttr(ctaUrl)}" style="color:${C.fg2};text-decoration:underline;">${escapeText(ctaUrl)}</a>
       </div>`
    : '';

  const sigBlock = sig
    ? `<div style="font-size:13px;color:${C.fg2};line-height:1.65;margin:28px 0 0;white-space:pre-wrap;">${escapeText(sig)}</div>`
    : '';

  const footerByline = businessName
    ? `Sent by <strong style="color:${C.fg2};">${escapeText(businessName)}</strong> via Ivy`
    : `Made with care · <a href="https://joinivy.ai" style="color:${C.muted};text-decoration:none;">joinivy.ai</a>`;

  // CAN-SPAM postal address. Only shown on unbranded sends (i.e.
  // Ivy itself as the sender - admin blasts, magic links, account
  // emails). Per-workspace transactional emails (booking confirmations,
  // invoices, etc.) carry the owner's branding and are exempt.
  // A business's own marketing emails (campaigns, win-back and similar)
  // carry the business's mailing address instead: showMailingAddress.
  const postalAddress = !businessName
    ? ivyPostalAddress()
    : (showMailingAddress ? String(branding?.mailingAddress || '').trim() : '');
  const postalBlock = postalAddress
    ? `<div style="margin-top:6px;font-size:10.5px;color:${C.muted2};letter-spacing:0.02em;">${escapeText(postalAddress)}</div>`
    : '';

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <meta name="color-scheme" content="dark only"/>
  <meta name="supported-color-schemes" content="dark only"/>
  <title>${escapeText(heading || 'Ivy')}</title>
</head>
<body style="margin:0;padding:0;background:${C.page};font-family:${fontSans};color:${C.fg};-webkit-font-smoothing:antialiased;mso-line-height-rule:exactly;">
  <!-- Hidden preheader: shows as the inbox-list preview text. Explicit
       value when provided (best - the caller writes deliberate preview
       copy); otherwise derived from the first chunk of the body. -->
  <div style="display:none;font-size:1px;color:${C.page};line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${escapeText((preheader || stripHtml(body || '')).slice(0, 140))}</div>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.page};">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"
               style="max-width:600px;width:100%;background:${C.surface};border:1px solid ${C.border};border-radius:16px;overflow:hidden;">

          <!-- Letterhead band -->
          <tr>
            <td style="padding:18px 28px;background:${C.surface2};border-bottom:1px solid ${C.border};">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="vertical-align:middle;">${headerLeft}</td>
                  <td style="vertical-align:middle;text-align:right;">${headerRight}</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:36px 32px 28px;">
              <h1 style="margin:0 0 18px;font-family:${fontDisplay};font-size:26px;letter-spacing:-0.025em;font-weight:500;line-height:1.2;color:${C.fg};">
                ${escapeHeading(heading)}
              </h1>
              <div style="font-size:15px;line-height:1.7;color:${C.fg};">
                ${body}
              </div>
              ${cta}
              ${sigBlock}
            </td>
          </tr>

          ${footer ? `
          <!-- Inline footer (caller-supplied legalese) -->
          <tr>
            <td style="padding:0 32px 28px;">
              <hr style="border:0;border-top:1px solid ${C.border};margin:0 0 16px;"/>
              <div style="font-size:12px;color:${C.muted};line-height:1.6;">
                ${footer}
              </div>
            </td>
          </tr>
          ` : ''}

          <!-- Brand stripe at the very bottom -->
          <tr>
            <td style="padding:16px 28px;background:${C.surface2};border-top:1px solid ${C.border};text-align:center;">
              <div style="font-size:11px;color:${C.muted2};letter-spacing:0.04em;">
                ${footerByline}
              </div>
              ${postalBlock}
              ${unsubscribeUrl
                ? `<div style="margin-top:8px;font-size:11px;color:${C.muted2};letter-spacing:0.02em;">
                     <a href="${unsubscribeUrl}" style="color:${C.muted};text-decoration:underline;">Unsubscribe</a>
                     &nbsp;·&nbsp;
                     <a href="${process.env.APP_URL || 'https://joinivy.ai'}/account?tab=notifications" style="color:${C.muted};text-decoration:underline;">Manage preferences</a>
                   </div>`
                : ''}
            </td>
          </tr>
        </table>

        <!-- Tagline below the card. Tiny, no boilerplate. -->
        <div style="margin-top:16px;font-size:11px;color:${C.muted2};line-height:1.5;max-width:600px;">
          Ivy is the all-in-one business platform for solopreneurs.<br/>
          One workspace · clients, calendar, invoices, messages, docs.
        </div>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// Pick a contrasting text color for buttons given the workspace's
// accent color. Bright accents (lime, yellow, light blue) get dark
// ink; dark accents (the original calm-theme #2E3168 indigo, deep
// reds, etc.) get off-white. Threshold tuned so #5CC98E lime → dark
// ink and #2E3168 indigo → light ink.
function pickAccentInk(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex || '');
  if (!m) return '#012B24';
  const r = parseInt(m[1].slice(0, 2), 16);
  const g = parseInt(m[1].slice(2, 4), 16);
  const b = parseInt(m[1].slice(4, 6), 16);
  // Standard relative-luminance approximation. >140 means "bright".
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 140 ? '#012B24' : '#ECF0F1';
}

function sanitizeColor(c) {
  if (!c || typeof c !== 'string') return null;
  const v = c.trim();
  return /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(v) ? v : null;
}
function sanitizeUrl(u) {
  if (!u || typeof u !== 'string') return null;
  const v = u.trim();
  // Interpolated raw into src="": no quotes, brackets or spaces, so an
  // owner (or Ivy) supplied logo URL cannot add attributes or markup.
  return /^https:\/\/[^\s"'<>`]+$/.test(v) ? v : null;
}
function escapeText(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// The heading is plain text supplied by callers (often from user data:
// a business name, an invoice number, a first name). It is rendered as
// element text, so `&<>"` is all that needs escaping; apostrophes stay
// readable. Callers pass RAW text - never pre-escape a heading.
function escapeHeading(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function escapeAttr(s) { return escapeText(s); }
// A link written into href="...". Quotes and angle brackets are what could
// end the attribute and start new markup, so those are escaped. `&` is left
// as it is: every link the app builds has query strings, and they have
// always been written this way.
function hrefAttr(u) {
  return String(u ?? '').replace(/["'<>]/g, (c) => ({ '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' }[c]));
}

// ─────────────────────────────────────────────────────────────────────
// Prefs-aware send wrappers
// ─────────────────────────────────────────────────────────────────────
//
// Most callers should use one of these instead of sendEmail() directly
// so the recipient's per-type opt-out is honored.
//
// `type` must be an EMAIL_NOTIFY_TYPE (bookings, invoices, documents,
// messages, marketing, billing) OR a CRITICAL_EMAIL_TYPE (verification,
// password_reset, account_deletion). Critical types bypass prefs.
//
// Returns { ok: boolean, sent: boolean, reason?: string } so the caller
// can tell "didn't fire because muted" apart from "Resend exploded".

// Resolve "which workspace does this email count against?" for the
// per-workspace daily quota (§2.8). Critical types (verification,
// password_reset, account_deletion) bypass the cap - those MUST go
// through or the user is locked out.
//
// The cap depends on the business (dailyCapsFor: lower until it has paid
// or put a card down). `inbound` is for the "a client wrote to you"
// notice: the client causes those, so they are counted on their own and
// never use up the allowance for the business's own emails.
async function gateByQuota(workspaceId, type, { inbound = false } = {}) {
  if (!workspaceId) return { ok: true };
  if (type && CRITICAL_EMAIL_TYPES.has(type)) return { ok: true };
  const q = inbound
    ? await tryConsumeQuota(workspaceId, 'email-inbound', INBOUND_NOTICE_EMAIL_CAP_PER_DAY)
    : await tryConsumeQuota(workspaceId, 'email', (await dailyCapsFor(workspaceId)).email);
  if (!q.ok) {
    console.warn(`[email] workspace ${workspaceId} hit daily cap (${q.count}/${q.cap})`);
  }
  return q;
}

async function workspaceForUser(userId) {
  if (!userId) return null;
  try {
    const { rows } = await sql`
      SELECT id FROM workspaces WHERE owner_id = ${userId} ORDER BY created_at ASC, id ASC LIMIT 1
    `;
    return rows[0]?.id || null;
  } catch { return null; }
}

async function workspaceForClient(clientId) {
  if (!clientId) return null;
  try {
    const { rows } = await sql`
      SELECT workspace_id FROM clients WHERE id = ${clientId} LIMIT 1
    `;
    return rows[0]?.workspace_id || null;
  } catch { return null; }
}

// An unsubscribe link is minted only for a category the recipient can
// actually turn off. A critical type has no opt-out, and an unknown type
// would mint a link that flips a key nothing reads (a dead unsubscribe).
function isOptional(type) {
  return !!type && !CRITICAL_EMAIL_TYPES.has(type) && EMAIL_NOTIFY_TYPES.includes(type);
}

// Clients manage their per-business switches in the client portal, not
// on the owner Account page.
function clientPrefsUrl() {
  return `${process.env.APP_URL || 'https://joinivy.ai'}/me/notifications`;
}

// Send a categorized email to a workspace owner (lookup by userId).
// `inboundNotice: true` marks an email a client caused (see gateByQuota).
export async function sendEmailToUser({ userId, type, to, subject, html, text, replyTo, headers, attachments, timeoutMs, inboundNotice = false }) {
  if (type && !(await userAllowsEmail(userId, type))) {
    return { ok: true, sent: false, reason: 'muted' };
  }
  const workspaceId = await workspaceForUser(userId);
  const q = await gateByQuota(workspaceId, type, { inbound: inboundNotice });
  if (!q.ok) return { ok: true, sent: false, reason: 'workspace-quota-exceeded' };
  // Mint a one-click unsubscribe URL for this owner + category. Critical
  // types (verification, password reset, etc.) skip — those have no
  // opt-out by design. Without a known userId we also skip; the generic
  // fallback in sendEmail still attaches a header pointing to the prefs
  // page so the email is never headerless.
  const unsubscribeUrl = (userId && isOptional(type))
    ? unsubscribeUrlFor({ scope: 'user', id: userId, type })
    : null;
  const unsubscribeAllUrl = unsubscribeUrl ? unsubscribeUrlFor({ scope: 'user', id: userId, type: 'all' }) : null;
  try {
    const result = await sendEmail({ to, subject, html, text, replyTo, headers, attachments, timeoutMs, unsubscribeUrl, unsubscribeAllUrl });
    return { ok: true, sent: true, result };
  } catch (err) {
    // Log loudly even though we don't throw - callers commonly wrap us
    // in try/catch expecting a throw on failure (Resend rate-limit, 422,
    // timeout). Without this line, a Resend outage silently swallows
    // every transactional email and operators only find out via user
    // complaints. Caller can still inspect { ok: false } if they care.
    console.error('[email/sendEmailToUser] send failed:', err.message, '(to', redactEmail(to), 'subject', JSON.stringify(subject).slice(0, 80) + ')');
    return { ok: false, sent: false, reason: err.message };
  }
}

// Send a categorized email to a client (lookup by clients.id). The
// workspace scoping is baked into clients.id (clients are workspace-
// scoped), so prefs are naturally per-workspace.
//
// `workspaceId` (optional) covers sends whose clients row is missing: a
// public booking or a document signer with no clients.id, or a row that
// was deleted. Without it such a send could not honor an opt-out made by
// address and would carry no working unsubscribe link, so it is routed
// through sendEmailToClientByAddress instead.
export async function sendEmailToClient({ clientId, workspaceId: workspaceHint, type, to, subject, html, text, replyTo, headers, attachments, timeoutMs }) {
  const workspaceId = await workspaceForClient(clientId);
  if (!workspaceId && workspaceHint && to && !Array.isArray(to)) {
    return sendEmailToClientByAddress({ workspaceId: workspaceHint, email: to, type, subject, html, text, replyTo, headers, attachments, timeoutMs });
  }
  if (type && !(await clientAllowsEmail(clientId, type))) {
    return { ok: true, sent: false, reason: 'muted' };
  }
  const q = await gateByQuota(workspaceId, type);
  if (!q.ok) return { ok: true, sent: false, reason: 'workspace-quota-exceeded' };
  const unsubscribeUrl = (clientId && isOptional(type))
    ? unsubscribeUrlFor({ scope: 'client', id: clientId, type })
    : null;
  const unsubscribeAllUrl = unsubscribeUrl ? unsubscribeUrlFor({ scope: 'client', id: clientId, type: 'all' }) : null;
  try {
    const result = await sendEmail({ to, subject, html, text, replyTo, headers, attachments, timeoutMs, unsubscribeUrl, unsubscribeAllUrl, prefsUrl: clientPrefsUrl() });
    return { ok: true, sent: true, result };
  } catch (err) {
    // Same rationale as sendEmailToUser above - log loud on failure so
    // a Resend outage doesn't silently lose every invoice receipt /
    // booking confirmation / etc.
    console.error('[email/sendEmailToClient] send failed:', err.message, '(to', redactEmail(to), 'subject', JSON.stringify(subject).slice(0, 80) + ')');
    return { ok: false, sent: false, reason: err.message };
  }
}

// Send a categorized email to a (workspace, email) pair when the
// caller doesn't have a clients.id handy (e.g. public booking flow).
// Looks up the client by email + workspace; if none exists, sends.
export async function sendEmailToClientByAddress({ workspaceId, email, type, subject, html, text, replyTo, headers, attachments, timeoutMs }) {
  if (type && !(await clientAllowsEmailByAddress({ email, workspaceId, type }))) {
    return { ok: true, sent: false, reason: 'muted' };
  }
  const q = await gateByQuota(workspaceId, type);
  if (!q.ok) return { ok: true, sent: false, reason: 'workspace-quota-exceeded' };
  // Token is keyed on (workspaceId, email) — the public endpoint then
  // updates every clients row in this workspace matching that address,
  // so the opt-out sticks whether or not a clients record exists today.
  const unsubscribeUrl = (workspaceId && email && isOptional(type))
    ? unsubscribeUrlFor({ scope: 'clientEmail', id: email, workspaceId, type })
    : null;
  const unsubscribeAllUrl = unsubscribeUrl ? unsubscribeUrlFor({ scope: 'clientEmail', id: email, workspaceId, type: 'all' }) : null;
  try {
    const result = await sendEmail({ to: email, subject, html, text, replyTo, headers, attachments, timeoutMs, unsubscribeUrl, unsubscribeAllUrl, prefsUrl: clientPrefsUrl() });
    return { ok: true, sent: true, result };
  } catch (err) {
    return { ok: false, sent: false, reason: err.message };
  }
}
