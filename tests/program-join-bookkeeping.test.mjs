// A new program subscriber, when remembering their payment customer fails.
//
// When a monthly program subscription starts, Ivy grants the enrollment,
// then (for a first-time buyer) remembers the customer the payment provider
// made, then records the free trial and any coupon, and tells the owner
// they have a new member. Remembering the customer is bookkeeping. A failure
// there used to abort everything after it: the provider retried the event,
// but by then the enrollment was already active, so the "new member" notice
// was skipped for good and the owner was never told.
//
//   [1] the write fails: the subscriber still gets access, the trial is
//       recorded and the owner is told, once
//   [2] the provider's next event stores the customer
//   [3] nothing changes when the write works
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/program-join-bookkeeping.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { applyProgramSubscription } from '../api/_lib/programs.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

const BOOM = `cus_boom_${S}`;
const FN = `pjb_boom_${S}`;

async function run() {
  await ensureSchemaApplied();
  let uid = null;
  try {
    uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${`pjb-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
      VALUES (${uid}, 'Join Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
    const program = (await sql`INSERT INTO programs (workspace_id, title, price_cents, billing, status)
      VALUES (${wid}, 'Coaching Club', 9900, 'month', 'published') RETURNING id`).rows[0].id;
    const mkClient = (n) => sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, ${`Buyer ${n}`}, ${`pjb-c${n}-${S}@example.com`}, 'lead') RETURNING id`.then((r) => r.rows[0].id);
    const c1 = await mkClient(1);
    const c2 = await mkClient(2);
    const sub = (id, clientId, customer, over = {}) => ({
      id, object: 'subscription', status: 'trialing', customer, cancel_at_period_end: false,
      trial_end: Math.floor(Date.now() / 1000) + 7 * 86400, current_period_end: Math.floor(Date.now() / 1000) + 7 * 86400,
      metadata: { purpose: 'program', program_id: program, client_id: clientId, workspace_id: wid },
      ...over,
    });
    const enrollment = (clientId) => sql`SELECT id, status FROM program_enrollments WHERE program_id = ${program} AND client_id = ${clientId}`.then((r) => r.rows[0]);
    const notices = (enrollmentId) => sql`SELECT COUNT(*)::int n FROM notifications WHERE user_id = ${uid} AND tag = ${`program-join-${enrollmentId}`}`.then((r) => r.rows[0].n);
    const customerOf = (clientId) => sql`SELECT stripe_customer_id FROM clients WHERE id = ${clientId}`.then((r) => r.rows[0].stripe_customer_id);

    // The database refuses exactly one write: storing this one customer id.
    await sql.query(`CREATE FUNCTION ${FN}() RETURNS trigger AS $f$ BEGIN
      IF NEW.stripe_customer_id = '${BOOM}' THEN RAISE EXCEPTION 'simulated database hiccup'; END IF; RETURN NEW; END $f$ LANGUAGE plpgsql`);
    await sql.query(`CREATE TRIGGER ${FN} BEFORE UPDATE ON clients FOR EACH ROW EXECUTE FUNCTION ${FN}()`);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] remembering the customer fails');
    let outcome = null; let threw = null;
    try { outcome = await applyProgramSubscription({ workspaceId: wid, sub: sub(`sub_pjb_1_${S}`, c1, BOOM) }); } catch (e) { threw = e; }
    assert(!threw && outcome === 'applied', `the event is still handled (${threw ? `threw: ${threw.message}` : outcome})`);
    const e1 = await enrollment(c1);
    assert(e1?.status === 'active', 'the subscriber has their access');
    assert((await sql`SELECT COUNT(*)::int n FROM program_trials WHERE program_id = ${program} AND client_id = ${c1}`).rows[0].n === 1, 'their free trial is recorded (one per person)');
    await settle();
    assert(await notices(e1?.id) === 1, 'the owner is told about the new member');
    assert(await customerOf(c1) === null, 'the customer was not stored (that is the write that failed)');
    // What the provider does next when an event errors: it sends it again.
    try { await applyProgramSubscription({ workspaceId: wid, sub: sub(`sub_pjb_1_${S}`, c1, BOOM) }); } catch { /* old behaviour threw again */ }
    await settle();
    assert(await notices(e1?.id) === 1, 'a repeat of the event does not tell them twice');

    // ════════════════════════════════════════════════════════════════
    console.log("\n[2] the provider's next event stores the customer");
    await sql.query(`DROP TRIGGER ${FN} ON clients`);
    outcome = await applyProgramSubscription({ workspaceId: wid, sub: sub(`sub_pjb_1_${S}`, c1, BOOM, { status: 'active', trial_end: null }) });
    assert(outcome === 'applied' && await customerOf(c1) === BOOM, 'the renewal event stores it');
    await settle();
    assert(await notices(e1?.id) === 1, 'and still only one notice');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] when the write works, nothing is different');
    outcome = await applyProgramSubscription({ workspaceId: wid, sub: sub(`sub_pjb_2_${S}`, c2, `cus_fine_${S}`) });
    const e2 = await enrollment(c2);
    await settle();
    assert(outcome === 'applied' && e2?.status === 'active' && await customerOf(c2) === `cus_fine_${S}` && await notices(e2?.id) === 1, 'access, customer and one notice');
    outcome = await applyProgramSubscription({ workspaceId: wid, sub: sub(`sub_pjb_3_${S}`, c2, `cus_other_${S}`) });
    assert(await customerOf(c2) === `cus_fine_${S}`, 'a client who already has a customer keeps it');
  } finally {
    await sql.query(`DROP TRIGGER IF EXISTS ${FN} ON clients`).catch(() => {});
    await sql.query(`DROP FUNCTION IF EXISTS ${FN}()`).catch(() => {});
    if (uid) await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
