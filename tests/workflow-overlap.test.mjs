// An automation sends once when two runs overlap.
//
// The runner looked for an earlier run, sent the emails and texts, and
// only then recorded the run. Two runs for the same automation and client
// that overlapped (a client saved twice in a moment, a retried request,
// two scheduler runs side by side) both found "no earlier run" and both
// sent. Each run now takes a short lease in one statement before it
// starts; the other one skips.
//
//   [1] three runs at the same moment: one email, one recorded run
//   [2] a later run the same day is still skipped; the lease is gone
//   [3] booking automations: one per visit, overlapping or not
//   [4] a lease held by a run in progress blocks; one left behind by a
//       run that was cut off is taken over once it has expired
//   [5] a waiting run picked up by two scheduler runs resumes once
//
// Run: node --import ./tests/bootstrap.mjs ./tests/workflow-overlap.test.mjs
process.env.APP_URL = 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { triggerWorkflow, resumeWaitingWorkflows, runLeaseKey, takeRunLease, releaseRunLease } from '../api/_lib/workflows.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const em = (k) => `wfo-${S}-${k}@example.com`;

// A provider that takes a moment to answer, so runs really do overlap.
const mails = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) {
    await new Promise((r) => setTimeout(r, 250));
    mails.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const mailsTo = (a) => mails.filter((m) => (Array.isArray(m.to) ? m.to : [m.to]).map((x) => String(x).toLowerCase()).includes(a.toLowerCase()));

async function run() {
  await ensureSchemaApplied();
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${em('owner')}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, 'Overlap Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const mkClient = async (k) => (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${ws}, ${`Client ${k}`}, ${em(k)}, 'active') RETURNING *`).rows[0];
  const mkWf = async (name, trigger, actions, triggerConfig = {}) => (await sql.query(
    `INSERT INTO workflows (workspace_id, name, trigger_type, trigger_config, actions, enabled) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,TRUE) RETURNING id`,
    [ws, name, trigger, JSON.stringify(triggerConfig), JSON.stringify(actions)])).rows[0].id;
  const runs = async (wf, clientId) => (await sql`SELECT status FROM workflow_runs WHERE workflow_id = ${wf} AND client_id = ${clientId}`).rows;
  const leases = async (like) => (await sql`SELECT lease_key FROM workflow_run_leases WHERE lease_key LIKE ${like}`).rows.length;
  const sendEmail = [{ type: 'send_email', config: { subject: 'Welcome', body: 'Hello {{firstName}}' } }];

  console.log('\n[1] three runs at the same moment');
  const welcome = await mkWf('Welcome', 'client_created', sendEmail);
  const c1 = await mkClient('one');
  const outs = await Promise.all([1, 2, 3].map(() => triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client: c1 })));
  assert(mailsTo(c1.email).length === 1, `one email, not three (${mailsTo(c1.email).length})`);
  assert(outs.reduce((n, o) => n + o.fired, 0) === 1, `one run reports that it fired (${JSON.stringify(outs.map((o) => o.fired))})`);
  let r = await runs(welcome, c1.id);
  assert(r.length === 1 && r[0].status === 'succeeded', `one run is on record (${r.length})`);

  console.log('\n[2] afterwards');
  assert((await leases(`run:${welcome}:${c1.id}:%`)) === 0, 'the lease is removed when the run ends');
  const later = await triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client: c1 });
  assert(later.fired === 0 && mailsTo(c1.email).length === 1, 'a later run the same day is skipped as before');
  assert((await leases(`run:${welcome}:${c1.id}:%`)) === 0, 'and leaves no lease behind');
  const c2 = await mkClient('two');
  const other = await triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client: c2 });
  assert(other.fired === 1 && mailsTo(c2.email).length === 1, 'another client is not affected');
  // An action that fails still releases the lease.
  await sql`UPDATE workflows SET enabled = FALSE WHERE id = ${welcome}`;
  const textOnly = await mkWf('Text only', 'client_created', [{ type: 'send_sms', config: { body: 'Hi' } }]);
  const c3 = await mkClient('three');
  await triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client: c3 });
  r = await runs(textOnly, c3.id);
  assert(r.length === 1 && r[0].status === 'failed' && (await leases(`run:${textOnly}:%`)) === 0, 'a run whose action fails is recorded and its lease removed');
  await sql`UPDATE workflows SET enabled = FALSE WHERE id = ${textOnly}`;

  console.log('\n[3] booking automations');
  const after = await mkWf('After your visit', 'booking_completed', sendEmail, { daysAfter: 1 });
  const c4 = await mkClient('four');
  const bookingId = '11111111-2222-4333-8444-555555555555';
  const visit = (occ) => triggerWorkflow({ workspaceId: ws, triggerType: 'booking_completed', client: c4, context: { bookingId, occurrenceDate: occ } });
  await Promise.all([visit('2026-12-01'), visit('2026-12-01')]);
  assert(mailsTo(c4.email).length === 1, `two overlapping runs for one visit: one email (${mailsTo(c4.email).length})`);
  await visit('2026-12-01');
  assert(mailsTo(c4.email).length === 1, 'the same visit again: skipped');
  await visit('2026-12-08');
  assert(mailsTo(c4.email).length === 2, 'the next visit in the series gets its own');
  assert(runLeaseKey({ workflow: { id: 'w' }, client: { id: 'c' }, context: { bookingId: 'b', occurrenceDate: '2026-12-01' } }) === 'run:w:c:b:b:2026-12-01', 'a booking run is keyed by booking and visit');
  assert(runLeaseKey({ workflow: { id: 'w' }, client: { id: 'c' } }) === `run:w:c:d:${new Date().toISOString().slice(0, 10)}`, 'any other run is keyed by client and day');
  assert(runLeaseKey({ workflow: { id: 'w' }, client: { id: 'c' }, isResume: true }) === null && runLeaseKey({ workflow: { id: 'w' }, client: {} }) === null, 'a resumed run and a run with no client record take no run lease');
  await sql`UPDATE workflows SET enabled = FALSE WHERE id = ${after}`;

  console.log('\n[4] held and abandoned leases');
  await sql`UPDATE workflows SET enabled = TRUE WHERE id = ${welcome}`;
  const c5 = await mkClient('five');
  const key5 = runLeaseKey({ workflow: { id: welcome }, client: c5 });
  assert((await takeRunLease(key5)) === true, 'a free lease is taken');
  assert((await takeRunLease(key5)) === false, 'it cannot be taken twice');
  let out = await triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client: c5 });
  assert(out.fired === 0 && mailsTo(c5.email).length === 0 && (await runs(welcome, c5.id)).length === 0, 'while another run holds it, this one sends nothing');
  assert((await leases(key5)) === 1, 'and does not remove the other run\'s lease');
  // The run holding it was cut off: its lease runs out.
  await sql`UPDATE workflow_run_leases SET expires_at = NOW() - INTERVAL '1 minute' WHERE lease_key = ${key5}`;
  out = await triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client: c5 });
  assert(out.fired === 1 && mailsTo(c5.email).length === 1, 'once it has expired, the next run takes over and sends');
  assert((await leases(key5)) === 0, 'and cleans up');
  await releaseRunLease(key5);

  console.log('\n[5] a waiting run');
  await sql`UPDATE workflows SET enabled = FALSE WHERE id = ${welcome}`;
  const drip = await mkWf('Wait then write', 'client_created', [{ type: 'wait', config: { hours: 1 } }, { type: 'send_email', config: { subject: 'Following up', body: 'Hi again {{firstName}}' } }]);
  const c6 = await mkClient('six');
  await triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client: c6 });
  const pendingRows = async () => (await sql`SELECT id FROM workflow_pending_runs WHERE workflow_id = ${drip}`).rows;
  assert((await pendingRows()).length === 1 && mailsTo(c6.email).length === 0, 'the run is waiting');
  await sql`UPDATE workflow_pending_runs SET resume_at = NOW() - INTERVAL '1 minute' WHERE workflow_id = ${drip}`;
  const pid = (await pendingRows())[0].id;
  const both = await Promise.all([resumeWaitingWorkflows({ prune: false }), resumeWaitingWorkflows({ prune: false })]);
  assert(mailsTo(c6.email).length === 1, `two scheduler runs at once: the follow-up is sent once (${mailsTo(c6.email).length})`);
  assert((await pendingRows()).length === 0, 'the waiting run is finished');
  assert((await leases(`pending:${pid}`)) === 0, 'its lease is gone');
  const again = await resumeWaitingWorkflows({ prune: false });
  assert(mailsTo(c6.email).length === 1, `a later scheduler run sends nothing more (${JSON.stringify([both, again]).slice(0, 80)})`);

  await sql`DELETE FROM workflow_run_leases WHERE lease_key LIKE ${`run:${welcome}%`} OR lease_key LIKE ${`run:${drip}%`}`;
  await sql`DELETE FROM workspaces WHERE id = ${ws}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
