// POST /api/admin/error-test  (operators only)
//
// Sends one clearly labelled test error to the crash-reporting service and
// says how the service answered. It exists because nothing else proves the
// reports arrive: a real fault may not happen for days, and when it does
// nobody is watching both places at once.
//
// Unlike a real report this one is waited for, so the answer can be shown.
// It goes through the same sender and the same DSN as a real one
// (api/_lib/crashReport.js); only the waiting is different.
//
// Returns { outcome, eventId, configured, environment }:
//   outcome  'sent' | 'off' | 'paused' | 'refused' | 'failed'
//   eventId  what to search for in the service, when a report was built
import { requireSameOrigin } from '../_lib/security.js';
import { requireSuperAdmin, getAdminActor } from '../_lib/admin.js';
import { recordAudit } from '../_lib/audit.js';
import { rateLimit } from '../_lib/rate-limit.js';
import { requestId } from '../_lib/monitoring.js';
import { parseDsn, sendCrashReportDetailed } from '../_lib/crashReport.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  if (!(await requireSuperAdmin(req, res))) return;

  try {
    const actor = await getAdminActor(req);
    // A button, not a firehose: the service counts every report against
    // the monthly allowance.
    const quota = await rateLimit({ key: `admin:error-test:${actor?.id || 'unknown'}`, max: 10, windowSeconds: 60 * 60 });
    if (!quota.allowed) {
      res.setHeader('Retry-After', String(quota.retryAfterSeconds || 3600));
      return res.status(429).json({ error: 'That is 10 test errors in an hour. Try again later.' });
    }

    const environment = process.env.SENTRY_ENVIRONMENT || process.env.VERCEL_ENV || 'production';
    const configured = !!parseDsn(process.env.SENTRY_DSN);
    const err = new Error(`Test error sent from the Ivy admin page at ${new Date().toISOString()}. Nothing is broken.`);
    err.name = 'IvyTestError';
    const result = await sendCrashReportDetailed(err, {
      tags: { request_id: requestId(req), test: 'true' },
      user: actor?.id ? { id: actor.id } : undefined,
      contexts: { request: { method: req.method, url: req.url, userAgent: req.headers?.['user-agent'] } },
      environment,
    });

    await recordAudit(req, {
      actor,
      action: 'admin.error_test',
      meta: { outcome: result.outcome, status: result.status, eventId: result.eventId },
    }).catch(() => {});

    res.setHeader('Cache-Control', 'no-store');
    return ok(res, { outcome: result.outcome, eventId: result.eventId, configured, environment });
  } catch (err) {
    return serverError(res, err);
  }
}
