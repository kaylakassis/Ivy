// The assistant respects a risk hold and a lapsed plan.
//
// The assistant's chat is free on purpose (an owner on the paywall can
// still talk to it), so its endpoints skip the paid-plan gate. That gate
// is also where two other rules live, and the assistant can create
// invoices, message clients and move bookings:
//   - a business on a risk hold does nothing at all
//   - a business without an active plan cannot be changed
//
//   [1] risk hold: every assistant endpoint answers "on hold", and no tool
//       changes anything
//   [2] lapsed plan: the chat still opens and looking things up works, but
//       nothing can be changed, no approval card is offered, and a card
//       from before the lapse cannot be approved
//   [3] an active plan, a business still onboarding, and a sponsored
//       account all work as before
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/ivy-standing-gate.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { executeIvyTool, STANDING_REFUSAL } from '../api/_lib/ivyTools.js';
import { workspaceStanding } from '../api/_lib/workspaceGate.js';
import ivyIndex from '../api/ivy/index.js';
import ivyStream from '../api/ivy/stream.js';
import ivyApprove from '../api/ivy/approve.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();

// No model, no email: nothing may leave the machine in this suite.
const outbound = [];
globalThis.fetch = async (url) => { outbound.push(String(url)); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); };

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined, written: '',
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    write(s) { this.written += s; return true; },
    flushHeaders() {},
    end(s) { if (s !== undefined) { try { this.body = JSON.parse(s); } catch { this.body = s; } } return this; },
  };
}
const req = ({ method = 'POST', body = {}, userId, url = '/api/ivy' }) => ({ method, url, query: {}, body, on() {},
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
    'x-forwarded-for': '203.0.113.78', cookie: `ivy_session=${signSession(userId)}` } });
const call = async (handler, opts) => { const r = mockRes(); await handler(req(opts), r); return r; };

const owners = [];
async function mkOwner(tag, { status = 'active', periodEnd = "30 days", onboarded = true, userType = null, hold = false } = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`ivy-standing-${tag}-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  if (userType) await sql`UPDATE users SET user_type = ${userType} WHERE id = ${uid}`;
  const wid = (await sql.query(
    `INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at, risk_hold_at)
     VALUES ($1, $2, ${periodEnd ? `NOW() + INTERVAL '${periodEnd}'` : 'NULL'}, ${onboarded ? 'NOW()' : 'NULL'}, ${hold ? 'NOW()' : 'NULL'}) RETURNING id`,
    [uid, status])).rows[0].id;
  const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, ${`Dana ${tag} ${S}`}, ${`dana-${tag}-${S}@example.com`}, 'active') RETURNING id`).rows[0].id;
  const o = { userId: uid, workspaceId: wid, clientId: cid, ctx: { workspaceId: wid, userId: uid } };
  owners.push(o);
  return o;
}
const count = (table, wid) => sql.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE workspace_id = $1`, [wid]).then((r) => r.rows[0].n);
// One tool of each kind: changes at once / waits for approval / only reads.
// No email address: adding a client WITH one can send an invite, which is a
// send to someone outside the business and so goes through an approval
// card. This helper is for a change that happens straight away.
const writeNow = (o) => executeIvyTool('add_client', { name: `New Person ${S} ${Math.random().toString(36).slice(2, 8)}` }, o.ctx);
const needsCard = (o) => executeIvyTool('send_message_to_client', { client_id: o.clientId, text: 'Hi, see you Tuesday' }, o.ctx);
const readOnly = (o) => executeIvyTool('list_clients', {}, o.ctx);

async function run() {
  await ensureSchemaApplied();
  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] a business on a risk hold');
    const held = await mkOwner('held', { hold: true });
    let s = await workspaceStanding(held.workspaceId);
    assert(s.onHold === true && s.canChange === false, 'is recognised as on hold, even with a paid plan');
    let r = await call(ivyIndex, { method: 'GET', userId: held.userId });
    assert(r.statusCode === 402 && r.body?.code === 'account_on_hold', `opening the assistant answers "on hold" (${r.statusCode})`);
    r = await call(ivyIndex, { method: 'POST', userId: held.userId, body: { message: 'Add a client called Sam' } });
    assert(r.statusCode === 402 && r.body?.code === 'account_on_hold', `sending a message answers "on hold" (${r.statusCode})`);
    r = await call(ivyStream, { method: 'POST', userId: held.userId, url: '/api/ivy/stream', body: { message: 'Add a client called Sam' } });
    assert(r.statusCode === 402 && r.body?.code === 'account_on_hold' && r.written === '', `the streamed reply answers "on hold" before any stream starts (${r.statusCode})`);
    assert(/hello@joinivy\.ai/.test(r.body?.message || '') && !/[—–]/.test(r.body?.message || ''), 'with the same plain message the rest of the app shows');
    assert((await sql`SELECT COUNT(*)::int AS n FROM ivy_messages m JOIN ivy_sessions x ON x.id = m.session_id WHERE x.workspace_id = ${held.workspaceId}`).rows[0].n === 0, 'nothing was saved or sent to the model');
    const before = await count('clients', held.workspaceId);
    let out = await writeNow(held);
    assert(out?.error === STANDING_REFUSAL.on_hold && await count('clients', held.workspaceId) === before, 'a tool that changes the business is refused, and nothing is added');
    out = await needsCard(held);
    assert(out?.error === STANDING_REFUSAL.on_hold && !out.needs_confirmation && await count('ivy_pending_actions', held.workspaceId) === 0, 'no approval card is offered either');
    // A card created before the hold cannot be approved.
    await sql`UPDATE workspaces SET risk_hold_at = NULL WHERE id = ${held.workspaceId}`;
    const card = await needsCard(held);
    await sql`UPDATE workspaces SET risk_hold_at = NOW() WHERE id = ${held.workspaceId}`;
    r = await call(ivyApprove, { userId: held.userId, body: { id: card.pending_id }, url: '/api/ivy/approve' });
    assert(card.needs_confirmation === true && r.statusCode === 402 && r.body?.code === 'account_on_hold', `approving a card from before the hold answers "on hold" (${r.statusCode})`);
    assert((await sql`SELECT COUNT(*)::int AS n FROM messages m JOIN message_threads t ON t.id = m.thread_id WHERE t.client_id = ${held.clientId}`).rows[0].n === 0, 'and the message was not sent');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] a business whose plan has lapsed');
    const lapsed = await mkOwner('lapsed', { status: 'canceled', periodEnd: null });
    s = await workspaceStanding(lapsed.workspaceId);
    assert(s.onHold === false && s.canChange === false && s.reason === 'inactive', 'is recognised as not active');
    r = await call(ivyIndex, { method: 'GET', userId: lapsed.userId });
    assert(r.statusCode === 200 && Array.isArray(r.body?.sessions), `the chat still opens: it is free on purpose (${r.statusCode})`);
    out = await readOnly(lapsed);
    assert(!out?.error && JSON.stringify(out).includes(`Dana lapsed ${S}`), 'looking things up still works');
    out = await executeIvyTool('remember', { fact: 'Prefers morning appointments' }, lapsed.ctx);
    assert(out?.needs_confirmation === true, "saving to the assistant's own memory is still offered");
    r = await call(ivyApprove, { userId: lapsed.userId, body: { id: out.pending_id }, url: '/api/ivy/approve' });
    assert(r.statusCode === 200 && r.body?.ok === true, `and approving it works: memory is not a change to the business (${r.statusCode})`);
    const cards0 = await count('ivy_pending_actions', lapsed.workspaceId);
    const n0 = await count('clients', lapsed.workspaceId);
    out = await writeNow(lapsed);
    assert(out?.error === STANDING_REFUSAL.inactive && await count('clients', lapsed.workspaceId) === n0, 'a tool that changes the business is refused, and nothing is added');
    out = await executeIvyTool('create_task', { title: 'Call Dana' }, lapsed.ctx);
    assert(out?.error === STANDING_REFUSAL.inactive && await count('tasks', lapsed.workspaceId) === 0, 'so is a task');
    out = await needsCard(lapsed);
    assert(out?.error === STANDING_REFUSAL.inactive && await count('ivy_pending_actions', lapsed.workspaceId) === cards0, 'no approval card is offered for something that could not run');
    assert(!/[—–]/.test(Object.values(STANDING_REFUSAL).join(' ')) && /Looking things up still works/.test(STANDING_REFUSAL.inactive), 'the refusal reads as a plain sentence and says what still works');
    // A card from while the plan was active cannot be approved after it lapsed.
    await sql`UPDATE workspaces SET subscription_status = 'active', subscription_period_end = NOW() + INTERVAL '5 days' WHERE id = ${lapsed.workspaceId}`;
    const card2 = await needsCard(lapsed);
    await sql`UPDATE workspaces SET subscription_status = 'canceled', subscription_period_end = NULL WHERE id = ${lapsed.workspaceId}`;
    r = await call(ivyApprove, { userId: lapsed.userId, body: { id: card2.pending_id }, url: '/api/ivy/approve' });
    assert(card2.needs_confirmation === true && r.statusCode === 402 && r.body?.error === 'subscription-required', `approving a card after the plan lapsed is refused (${r.statusCode})`);
    let row = (await sql`SELECT executed_at FROM ivy_pending_actions WHERE id = ${card2.pending_id}`).rows[0];
    assert(row.executed_at == null && (await sql`SELECT COUNT(*)::int AS n FROM messages m JOIN message_threads t ON t.id = m.thread_id WHERE t.client_id = ${lapsed.clientId}`).rows[0].n === 0, 'nothing was sent, and the card is not used up');
    r = await call(ivyApprove, { method: 'DELETE', userId: lapsed.userId, body: { id: card2.pending_id }, url: '/api/ivy/approve' });
    assert(r.statusCode === 200 && r.body?.dismissed === true, 'the owner can still skip the card');
    assert(outbound.filter((u) => /anthropic|api\.resend/.test(u)).length === 0, 'none of the refused requests reached the model or the mail service');
    // Renewed in time: a fresh card approves normally.
    await sql`UPDATE workspaces SET subscription_status = 'active', subscription_period_end = NOW() + INTERVAL '30 days' WHERE id = ${lapsed.workspaceId}`;
    const card3 = await needsCard(lapsed);
    r = await call(ivyApprove, { userId: lapsed.userId, body: { id: card3.pending_id }, url: '/api/ivy/approve' });
    assert(r.statusCode === 200 && r.body?.ok === true, `once the plan is renewed, approving works again (${r.statusCode})`);
    // A trial that ran out is the same as lapsed.
    const expired = await mkOwner('trial-over', { status: 'trialing', periodEnd: null });
    await sql`UPDATE workspaces SET trial_ends_at = NOW() - INTERVAL '2 days' WHERE id = ${expired.workspaceId}`;
    out = await writeNow(expired);
    assert(out?.error === STANDING_REFUSAL.inactive, 'a trial that has run out cannot change things either');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] businesses that can act are not held back');
    const active = await mkOwner('active');
    out = await writeNow(active);
    assert(!out?.error && await count('clients', active.workspaceId) === 2, 'an active plan: the change is made');
    out = await needsCard(active);
    assert(out?.needs_confirmation === true, 'and a sensitive action is offered for approval as before');
    const trial = await mkOwner('trial', { status: 'trialing', periodEnd: null });
    await sql`UPDATE workspaces SET trial_ends_at = NOW() + INTERVAL '5 days' WHERE id = ${trial.workspaceId}`;
    out = await writeNow(trial);
    assert(!out?.error, 'a running trial: the change is made');
    const onboarding = await mkOwner('onboarding', { status: 'inactive', periodEnd: null, onboarded: false });
    out = await writeNow(onboarding);
    assert(!out?.error && (await workspaceStanding(onboarding.workspaceId)).canChange === true, 'a brand-new business still setting up (no plan yet): the change is made');
    const sponsored = await mkOwner('sponsored', { status: 'inactive', periodEnd: null, userType: 'sponsored' });
    out = await writeNow(sponsored);
    assert(!out?.error, 'a sponsored account with no plan: the change is made');
    await sql`UPDATE workspaces SET risk_hold_at = NOW() WHERE id = ${sponsored.workspaceId}`;
    out = await writeNow(sponsored);
    assert(out?.error === STANDING_REFUSAL.on_hold, 'but a risk hold stops a sponsored account too');
    assert((await workspaceStanding('00000000-0000-0000-0000-000000000000')).canChange === false, 'a business that does not exist cannot be changed');
  } finally {
    for (const o of owners) await sql`DELETE FROM users WHERE id = ${o.userId}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
