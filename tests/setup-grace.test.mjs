// The free setup period has an end.
//
// A new business starts with no plan and no trial. Every paid feature is
// open while it sets up, and the paywall begins when setup is finished.
// "Finished" is only recorded when the app itself says so (POST
// /api/onboarding/complete), so an account that never sent that request
// kept the whole product, free, for good.
//
// The exemption is now bounded by the age of the business.
//
//   [1] the rule (setupGraceOpen)
//   [2] the paywall gate: open while setting up, closed once the period is
//       over, open again with a trial or plan
//   [3] a real paid endpoint is refused the same way
//   [4] the assistant follows the same rule
//   [5] the app is told, so the wizard can show the paywall
//   [6] the wizard's own progress and "finish" requests still work
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/setup-grace.test.mjs
import { readFileSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { ensureActiveWorkspace, evictWorkspaceGateCache, workspaceStanding } from '../api/_lib/workspaceGate.js';
import { setupGraceOpen, SETUP_GRACE_DAYS, userContext, invalidateOwnerWorkspace } from '../api/_lib/clientPortal.js';
import clientsHandler from '../api/clients/index.js';
import completeHandler from '../api/onboarding/complete.js';
import stateHandler from '../api/onboarding/state.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
  };
}
let ipN = 0;
const mkReq = ({ method = 'POST', body = {}, query = {}, cookie } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', 'x-forwarded-for': `198.51.101.${(ipN++ % 200) + 10}`, ...(cookie ? { cookie } : {}) },
});
const call = async (handler, r) => { const res = mkRes(); await handler(r, res); return res; };

const users = [];
async function mkOwner(tag, { userType = null } = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`setup-grace-${tag}-${S}@example.com`}, 'x', 'New Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  if (userType) await sql`UPDATE users SET user_type = ${userType} WHERE id = ${uid}`;
  users.push(uid);
  // The way signup leaves a new business: no plan, no trial, setup not finished.
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status, trial_ends_at, onboarded_at)
    VALUES (${uid}, 'incomplete', NULL, NULL) RETURNING id`).rows[0].id;
  return { uid, wid, user: { id: uid, email: `setup-grace-${tag}-${S}@example.com`, user_type: userType || 'regular', signup_role: 'owner' }, cookie: `ivy_session=${signSession(uid)}` };
}
// Make the business look like it was created `days` ago.
const age = async (o, days) => {
  await sql`UPDATE workspaces SET created_at = NOW() - (${days}::numeric * INTERVAL '1 day') WHERE id = ${o.wid}`;
  evictWorkspaceGateCache(o.wid);
  invalidateOwnerWorkspace(o.uid);
};
const gate = async (o) => { const res = mkRes(); const id = await ensureActiveWorkspace(o.user, mkReq({ method: 'PATCH' }), res); return { id, res }; };

async function run() {
  await ensureSchemaApplied();
  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the rule');
    const DAY = 86400000; const now = Date.now();
    assert(SETUP_GRACE_DAYS === 7, 'the free setup period is 7 days');
    assert(setupGraceOpen({ onboarded_at: null, created_at: new Date(now - 60000) }, now) === true, 'a business made a minute ago is still setting up');
    assert(setupGraceOpen({ onboarded_at: null, created_at: new Date(now - 7 * DAY + 60000).toISOString() }, now) === true, 'so is one a minute short of 7 days');
    assert(setupGraceOpen({ onboarded_at: null, created_at: new Date(now - 7 * DAY) }, now) === false, 'at 7 days the period is over');
    assert(setupGraceOpen({ onboarded_at: null, created_at: new Date(now - 400 * DAY) }, now) === false, 'and stays over');
    assert(setupGraceOpen({ onboarded_at: new Date(), created_at: new Date() }, now) === false, 'a business that finished setup is not "setting up"');
    assert(setupGraceOpen({ onboarded_at: null }, now) === false && setupGraceOpen({ onboarded_at: null, created_at: 'not a date' }, now) === false && setupGraceOpen(null, now) === false, 'anything it cannot read counts as not setting up');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the paywall gate');
    const A = await mkOwner('a');
    let g = await gate(A);
    assert(g.id === A.wid && g.res.statusCode === 200, 'a new business setting up: paid features are open');
    await age(A, 6.9);
    g = await gate(A);
    assert(g.id === A.wid, 'still open on day 6');
    await age(A, 8);
    g = await gate(A);
    assert(g.id === null && g.res.statusCode === 402 && g.res.body?.error === 'subscription-required', `setup never finished, 8 days on: refused (${g.res.statusCode})`);
    assert(/free setup time has ended/.test(g.res.body?.message || '') && !/[—–]/.test(g.res.body.message), `and says why (${g.res.body?.message})`);
    assert(g.res.body?.status === 'incomplete', 'with the status the apps already understand');
    g = await gate(A);
    assert(g.id === null, 'asking again does not get through');
    // Starting a trial or a plan opens it again, setup still unfinished.
    await sql`UPDATE workspaces SET subscription_status = 'trialing', trial_ends_at = NOW() + INTERVAL '7 days' WHERE id = ${A.wid}`;
    evictWorkspaceGateCache(A.wid);
    g = await gate(A);
    assert(g.id === A.wid, 'once a trial is running, setup carries on');
    await sql`UPDATE workspaces SET subscription_status = 'incomplete', trial_ends_at = NULL WHERE id = ${A.wid}`;
    evictWorkspaceGateCache(A.wid);
    // A sponsored account is never billed, whatever its setup state.
    const Sp = await mkOwner('sponsored', { userType: 'sponsored' });
    await age(Sp, 30);
    g = await gate(Sp);
    assert(g.id === Sp.wid, 'a sponsored account is unaffected');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] a real paid endpoint');
    let r = await call(clientsHandler, mkReq({ cookie: A.cookie, body: { name: 'Free Rider', email: `fr-${S}@example.com` } }));
    assert(r.statusCode === 402, `adding a client is refused after the setup period (${r.statusCode})`);
    assert((await sql`SELECT COUNT(*)::int n FROM clients WHERE workspace_id = ${A.wid}`).rows[0].n === 0, 'and nothing was created');
    const B = await mkOwner('b');
    r = await call(clientsHandler, mkReq({ cookie: B.cookie, body: { name: 'First Client', email: `fc-${S}@example.com` } }));
    assert(r.statusCode === 201, `a business still inside it can add one (${r.statusCode})`);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] the assistant');
    assert((await workspaceStanding(B.wid)).canChange === true, 'still setting up: the assistant can make changes');
    const st = await workspaceStanding(A.wid);
    assert(st.canChange === false && st.onHold === false && st.reason === 'inactive', `setup period over, no plan: it cannot (${JSON.stringify(st)})`);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] the app is told');
    let ctx = await userContext(B.user);
    assert(ctx.owns?.setupGraceEnded === false && ctx.subscription?.isActive === false, 'inside the period: the wizard runs as before');
    ctx = await userContext(A.user);
    assert(ctx.owns?.setupGraceEnded === true && ctx.subscription?.isActive === false && !ctx.owns.onboardedAt, 'period over and no plan: the app knows to show the paywall');
    await sql`UPDATE workspaces SET onboarded_at = NOW() WHERE id = ${B.wid}`;
    await age(B, 30);
    ctx = await userContext(B.user);
    assert(ctx.owns?.setupGraceEnded === false, 'a business that finished setup is never flagged, however old');
    const page = readFileSync(new URL('../src/features/onboarding/OnboardingPage.jsx', import.meta.url), 'utf8');
    assert(/ctx\?\.owns\?\.setupGraceEnded\s*&& !ctx\?\.subscription\?\.isActive && !ctx\?\.subscription\?\.onHold/.test(page) && /if \(walled\) return <Paywall ctx=\{ctx\} onRefresh=\{refresh\}\/>;/.test(page),
      'the wizard shows the paywall then, and not on a risk hold or with a plan');

    // ════════════════════════════════════════════════════════════════
    console.log("\n[6] the wizard's own requests");
    r = await call(stateHandler, mkReq({ method: 'PATCH', cookie: A.cookie, body: { currentStep: 'about' } }));
    assert(r.statusCode === 200, `progress can still be saved after the period (${r.statusCode})`);
    r = await call(completeHandler, mkReq({ cookie: A.cookie }));
    assert(r.statusCode === 200 && !!(await sql`SELECT onboarded_at FROM workspaces WHERE id = ${A.wid}`).rows[0].onboarded_at, 'and setup can still be finished, which leads to the normal paywall');
    evictWorkspaceGateCache(A.wid);
    g = await gate(A);
    assert(g.id === null && g.res.statusCode === 402, 'finishing setup late does not open anything without a plan');
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
