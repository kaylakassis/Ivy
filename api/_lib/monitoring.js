// Server monitoring - reports to Sentry when SENTRY_DSN is set, otherwise
// a console.error shim so dev / preview deploys don't need any infra.
//
// The report is one small HTTPS request built in crashReport.js, not the
// Sentry SDK: this module is reachable from every function under api/, and
// the SDK added about 2,600 files to each of them (see crashReport.js).
// `reportError` always logs to the function log first, then best-effort
// forwards.
//
// Usage:
//   import { reportError } from './monitoring.js';
//   reportError(err, { req, extra: { invoiceId } });
//
// Required env: SENTRY_DSN (otherwise this module is a no-op forwarder)
// Optional env: SENTRY_ENVIRONMENT (defaults to VERCEL_ENV or 'production')
//               SENTRY_MAX_PER_KEY_PER_HOUR (defaults to '20')
import crypto from 'crypto';
import { redact, redactObject } from './logRedact.js';
import { sendCrashReport } from './crashReport.js';
import { scrubUrl } from '../../src/lib/scrubUrl.js';

// Expected refusals, not faults: never reported. A match anywhere in the
// error's message, or in "Name: message", leaves it out.
const NOT_REPORTED = ['Unauthorized', 'Bad request'];

function isExpected(err) {
  const message = typeof err === 'string' ? err : String(err?.message ?? '');
  const named = `${err?.name || 'Error'}: ${message}`;
  return NOT_REPORTED.some((text) => message.includes(text) || named.includes(text));
}

// Source-side error sampling. Without this, a single bad code path at
// 10K users sends 10K errors to Sentry in the same minute and burns
// the monthly quota before anyone wakes up. Each unique error signature
// is capped at N captures per hour; the rest get logged-only.
//
// Signature = (message, top-of-stack frame). Cheap fingerprint.
// State is per-function-invocation (Vercel functions are short-lived);
// that's fine because the cap exists to prevent in-burst floods, not
// long-term suppression.
const MAX_PER_KEY = Number(process.env.SENTRY_MAX_PER_KEY_PER_HOUR || '20');
const HOUR_MS = 60 * 60 * 1000;
const _errorCounts = new Map(); // fingerprint -> { count, since }

function errorFingerprint(err) {
  const msg = err?.message || String(err);
  const firstFrame = (err?.stack || '').split('\n')[1] || '';
  return crypto.createHash('sha1').update(msg + '|' + firstFrame).digest('hex').slice(0, 16);
}

function shouldSampleToSentry(err) {
  const fp = errorFingerprint(err);
  const now = Date.now();
  const slot = _errorCounts.get(fp);
  if (!slot || (now - slot.since) > HOUR_MS) {
    _errorCounts.set(fp, { count: 1, since: now });
    return true;
  }
  slot.count++;
  return slot.count <= MAX_PER_KEY;
}

// Request ID propagation. Every API request gets a short ID stamped
// on its req object (via withMonitoring or requestId() lazy-getter)
// and echoed in the X-Request-Id response header. reportError + log
// helpers pull it in automatically so a single 500 in the response
// can be traced to every log line of the request that produced it.
export function requestId(req) {
  if (!req) return null;
  if (req._ivyRequestId) return req._ivyRequestId;
  const incoming = req.headers?.['x-request-id'];
  // Trust the upstream ID if it's a sensible shape (alphanumeric +
  // dashes, ≤ 64 chars), otherwise mint our own. Prevents header
  // injection (newlines, control chars) from contaminating logs.
  const id = (incoming && /^[A-Za-z0-9_-]{1,64}$/.test(incoming))
    ? incoming
    : crypto.randomBytes(8).toString('hex');
  req._ivyRequestId = id;
  return id;
}

export function reportError(err, { req, extra, workspaceId, userId } = {}) {
  const reqId = requestId(req);
  // Always log to the function log so we have something even if Sentry
  // is wedged or DSN isn't set yet on this deploy.
  // Logs feed third-party aggregators where any insider at that vendor
  // can read them - redact emails / phones / tokens before write.
  console.error('[monitoring]', redact(err?.message || String(err)), {
    requestId: reqId,
    method: req?.method,
    url: redact(scrubUrl(req?.url)),
    workspaceId, userId,
    ...redactObject(extra || {}),
  });

  if (!process.env.SENTRY_DSN || isExpected(err)) return null;
  if (!shouldSampleToSentry(err)) return null;

  // Fire-and-forget. Don't await - `reportError` is called from request
  // handlers and we don't want to delay the response. sendCrashReport
  // never rejects; the catch is a second lock on the same door.
  const tags = {};
  if (reqId) tags.request_id = reqId;
  if (workspaceId) tags.workspace_id = workspaceId;
  const contexts = {};
  if (req) {
    contexts.request = {
      method: req.method,
      // Without the secret part of a link (/api/sign/<token>, ?token=...):
      // the error service is a third party and keeps what it is sent.
      url: scrubUrl(req.url),
      userAgent: req.headers?.['user-agent'],
    };
  }
  if (extra) contexts.extra = extra;
  sendCrashReport(err, {
    tags,
    contexts,
    user: userId ? { id: userId } : undefined,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.VERCEL_ENV || 'production',
  }).catch(() => { /* already logged above */ });

  return null;
}

// Stamp the X-Request-Id response header. Call from any handler that
// wants the round-trip ID visible to the client (useful when a user
// reports an error - they paste the ID and we grep the logs).
export function stampRequestId(req, res) {
  const id = requestId(req);
  try { res.setHeader('X-Request-Id', id); } catch { /* response already sent */ }
  return id;
}
