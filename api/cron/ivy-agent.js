// /api/cron/ivy-agent - the proactive Ivy loop. Per workspace, detect overnight
// signals (overdue invoices, a quiet calendar, a fresh review, waiting leads)
// and store them as PENDING ivy_suggestions the owner acts on in one tap. See
// api/_lib/ivyAgent.js. Idempotent via ivy_suggestions.dedupe_key (per
// owner-local day), so re-running is safe - a signal suggests at most once/day.
//
// Only owners who aren't fully lapsed (trialing/active/past_due) are processed.
// Deadline-bounded, and LEAST RECENTLY RUN FIRST (workspaces.ivy_agent_ran_at,
// stamped after every workspace, whether or not it worked). A run that runs
// out of time leaves the ones it did not reach with the oldest stamps, so
// the next run starts with them. It used to rescan from the first workspace
// id every run: re-running a business is not a quick no-op (it re-reads its
// invoices, calendar, reviews and leads), so once there were more businesses
// than one run could cover, the rest never got suggestions at all.
import { sql } from '../_lib/db.js';
import { cronAuthorized } from '../_lib/cronAuth.js';
import { trackCron } from '../_lib/cronMetrics.js';
import { runIvyAgentForWorkspace } from '../_lib/ivyAgent.js';
import { ok, serverError, unauthorized } from '../_lib/json.js';
import { withDeadline } from '../_lib/cronShard.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';

const BATCH_SIZE = 100;
const BUDGET_MS = 250_000; // under the api/cron/** 300s function cap

async function handler(req, res) {
  if (!(await cronAuthorized(req))) return unauthorized(res);

  try {
    await ensureSchemaApplied();
    let scanned = 0, created = 0, batches = 0, complete = false;
    // Rows stamped during this run are not picked again by it.
    const runStart = new Date();
    // If a stamp could not be written the row comes straight back: stop
    // rather than run the same business over and over.
    const seen = new Set();
    await withDeadline(async (deadline) => {
      while (Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        const { rows } = await sql`
          SELECT w.id FROM workspaces w
           WHERE w.subscription_status IN ('trialing','active','past_due')
             AND (w.ivy_agent_ran_at IS NULL OR w.ivy_agent_ran_at < ${runStart})
           ORDER BY w.ivy_agent_ran_at ASC NULLS FIRST, w.id ASC
           LIMIT ${BATCH_SIZE}`;
        if (rows.length === 0) { complete = true; break; }
        if (rows.every((r) => seen.has(r.id))) break;
        batches += 1;
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          scanned += 1;
          try {
            // eslint-disable-next-line no-await-in-loop
            const out = await runIvyAgentForWorkspace(r.id);
            created += out.created;
          } catch (err) {
            // eslint-disable-next-line no-console
            console.warn('[ivy-agent] workspace failed', r.id, err.message);
          }
          // eslint-disable-next-line no-await-in-loop
          await sql`UPDATE workspaces SET ivy_agent_ran_at = NOW() WHERE id = ${r.id}`.catch(() => {});
          if (Date.now() >= deadline) break;
        }
      }
    }, { budgetMs: BUDGET_MS });

    return ok(res, { scanned, created, batches, complete });
  } catch (err) {
    return serverError(res, err);
  }
}

export default trackCron('ivy-agent', handler);
