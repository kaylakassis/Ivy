// /api/cron/autopay-sweep - hourly.
//
// Follows up on automatic invoice payments:
//
//   • a charge whose answer never arrived (a timeout, or the payment
//     provider having trouble). We do not know whether the client was
//     charged. The sweep asks again with the SAME key, so the provider
//     answers with the original result instead of charging twice.
//   • a retry that is due (a card that was refused for lack of funds is
//     tried again a few days later).
//
// Why hourly: this used to run only from the daily recurring-invoices
// job. The provider keeps a key for 24 hours and the sweep gives up after
// 20 (api/_lib/autopay.js), so a charge made just after the daily run
// waited almost a full day and was then past the point where it could
// still be looked up. The invoice was marked "check this payment" and the
// client could already have been charged with nothing recorded. Running
// every hour finds the answer within about an hour.
//
// Safe to overlap with the daily job, which still runs the same sweep:
// each invoice is claimed by one conditional UPDATE before anything is
// sent, so two runs never work on the same one.
import { cronAuthorized } from '../_lib/cronAuth.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import { runAutopaySweep } from '../_lib/autopay.js';
import { trackCron } from '../_lib/cronMetrics.js';
import { ok, serverError, unauthorized } from '../_lib/json.js';

async function handler(req, res) {
  if (!(await cronAuthorized(req))) return unauthorized(res);
  try {
    await ensureSchemaApplied();
    const stats = await runAutopaySweep({ deadline: Date.now() + 240_000 });
    return ok(res, stats);
  } catch (err) {
    return serverError(res, err);
  }
}

export default trackCron('autopay-sweep', handler);
