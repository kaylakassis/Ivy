// /api/admin/ivy-eval  (operator only): the assistant checks.
//
//   GET                      the question set, the graders, recent runs,
//                            and the run named by ?run= (or the latest)
//   POST { action: 'start', kind: 'trial' | 'full', grader }
//                            begins a run and returns its steps
//   POST { action: 'step', runId, caseId }
//                            asks one question and marks the answer
//   POST { action: 'finish', runId }
//
// The page drives a run one step at a time so that no single request has to
// wait for all of them. Every step spends a little on the AI account, so
// starting runs and taking steps are both capped. See api/_lib/ivyEval.js.
import { requireSameOrigin } from '../_lib/security.js';
import { requireSuperAdmin } from '../_lib/admin.js';
import { readSession } from '../_lib/auth.js';
import { readBody } from '../_lib/body.js';
import { rateLimit } from '../_lib/rate-limit.js';
import { sql } from '../_lib/db.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import {
  checksAvailable, questionSet, startRun, runStep, finishRun, runReport, recentRuns, GRADERS,
} from '../_lib/ivyEval.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';

const RUNS_PER_HOUR = 6;
const STEPS_PER_HOUR = 400;
const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

async function whoStarted(req) {
  try {
    const s = readSession(req);
    if (!s?.sub) return 'operator';
    const r = await sql`SELECT email FROM users WHERE id = ${s.sub}`;
    return r.rows[0]?.email || 'operator';
  } catch { return 'operator'; }
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return methodNotAllowed(res, ['GET', 'POST']);
  if (!requireSameOrigin(req, res)) return;
  if (!(await requireSuperAdmin(req, res))) return;
  try {
    await ensureSchemaApplied();
    res.setHeader?.('Cache-Control', 'no-store');

    if (req.method === 'GET') {
      const runs = await recentRuns();
      const wanted = isUuid(req.query?.run) ? req.query.run : runs[0]?.id || null;
      return ok(res, {
        available: checksAvailable(),
        ...questionSet(),
        runs,
        run: wanted ? await runReport(wanted) : null,
      });
    }

    const body = await readBody(req);
    const action = String(body?.action || '');

    if (action === 'start') {
      const kind = body.kind === 'full' ? 'full' : 'trial';
      const grader = typeof body.grader === 'string' && GRADERS[body.grader] ? body.grader : null;
      if (!grader) return badRequest(res, 'Choose a grader first.');
      const quota = await rateLimit({ key: 'ivy-eval:start', max: RUNS_PER_HOUR, windowSeconds: 60 * 60 });
      if (!quota.allowed) return res.status(429).json({ error: `That is ${RUNS_PER_HOUR} runs in the last hour, which is the limit. Each run spends a little on the AI account, so please wait before starting another.` });
      const started = await startRun({ kind, grader, startedBy: await whoStarted(req) });
      if (!started.ok) return badRequest(res, started.error);
      return ok(res, { runId: started.run.id, steps: started.steps, run: await runReport(started.run.id) });
    }

    if (action === 'step') {
      if (!isUuid(body.runId) || typeof body.caseId !== 'string' || body.caseId.length > 60) return badRequest(res, 'Missing run or question.');
      const quota = await rateLimit({ key: 'ivy-eval:step', max: STEPS_PER_HOUR, windowSeconds: 60 * 60 });
      if (!quota.allowed) return res.status(429).json({ error: 'Too many questions asked in the last hour. Please wait before continuing.' });
      const out = await runStep(body.runId, body.caseId);
      if (!out.ok) return badRequest(res, out.error);
      return ok(res, { ok: true, run: await runReport(body.runId) });
    }

    if (action === 'finish') {
      if (!isUuid(body.runId)) return badRequest(res, 'Missing run.');
      await finishRun(body.runId);
      return ok(res, { ok: true, run: await runReport(body.runId), runs: await recentRuns() });
    }

    return badRequest(res, 'Unknown action.');
  } catch (err) {
    return serverError(res, err);
  }
}
