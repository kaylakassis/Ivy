// The hourly operator alert reports what the limits and locks have been
// turning away, so suspicious behaviour is seen and not only stopped.
//
//   [1] a quiet hour reports nothing
//   [2] one network address failing sign-in for several different emails
//   [3] one person mistyping their own password is not reported
//   [4] far more failed sign-ins than normal, spread over many addresses
//   [5] an account whose password was right and whose 2-step code was wrong
//       again and again
//   [6] an account refused for changing things faster than a person can
//   [7] only the last hour counts
//   [8] the check runs as part of the hourly job, and the email has no
//       em or en dashes
//
// Run: node --import ./tests/bootstrap.mjs ./tests/ops-alerts-traffic.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import {
  checkUnusualTraffic, runOpsChecks, SIGNIN_ADDRESS_MIN, SIGNIN_ADDRESS_EMAILS, SIGNIN_TOTAL_MIN, TWO_STEP_ACCOUNT_MIN,
} from '../api/cron/ops-alerts.js';
import { renderOpsAlertEmail } from '../api/_lib/opsAlerts.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const WATCHED = ['auth.login_fail', 'auth.mfa_failed', 'api.write_limit'];
const clear = () => sql`DELETE FROM audit_events WHERE action = ANY(${WATCHED}) AND created_at > NOW() - INTERVAL '3 hours'`;
const note = (action, { ip = null, email = null, actor = null, actorEmail = null, age = '5 minutes' } = {}) => sql.query(
  `INSERT INTO audit_events (actor_user_id, actor_email, action, meta, ip, created_at)
   VALUES ($1, $2, $3, $4::jsonb, $5, NOW() - $6::interval)`,
  [actor, actorEmail, action, JSON.stringify(email ? { email } : {}), ip, age]);
const keys = (alerts) => alerts.map((a) => a.key).sort().join(',');
const find = (alerts, key) => alerts.find((a) => a.key === key);

async function run() {
  await ensureSchemaApplied();
  const userIds = [];
  const mkUser = async (tag) => {
    const email = `traffic-${tag}-${S}@example.com`;
    const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${email}, 'x', 'Traffic', NOW()) RETURNING id`).rows[0].id;
    userIds.push(id);
    return { id, email };
  };
  try {
    console.log('\n[1] a quiet hour');
    await clear();
    let alerts = await checkUnusualTraffic();
    assert(alerts.length === 0, `nothing is reported (${keys(alerts) || 'none'})`);

    console.log('\n[2] one address, several emails');
    assert(SIGNIN_ADDRESS_MIN === 15 && SIGNIN_ADDRESS_EMAILS === 5, 'the line is 15 failed sign-ins for 5 or more different emails from one address');
    for (let i = 0; i < 14; i++) await note('auth.login_fail', { ip: '203.0.113.9', email: `victim${i % 6}@example.com` });   // eslint-disable-line no-await-in-loop
    alerts = await checkUnusualTraffic();
    assert(!find(alerts, 'signin_guessing'), 'fourteen is under the line');
    await note('auth.login_fail', { ip: '203.0.113.9', email: 'victim5@example.com' });
    alerts = await checkUnusualTraffic();
    const g = find(alerts, 'signin_guessing');
    assert(!!g && g.severity === 'warning' && /1 network address\b/.test(g.title), `the fifteenth reports it ("${g?.title}")`);
    assert(/203\.0\.113\.9: 15 failed sign-ins for 6 different emails/.test(g?.detail || '') && /Audit log/.test(g?.where || ''), `naming the address, the count and where to look ("${(g?.detail || '').slice(0, 70)}")`);

    console.log('\n[3] one person mistyping their own password');
    await clear();
    for (let i = 0; i < 20; i++) await note('auth.login_fail', { ip: '203.0.113.20', email: 'forgetful@example.com' });   // eslint-disable-line no-await-in-loop
    alerts = await checkUnusualTraffic();
    assert(alerts.length === 0, `twenty failures for one email from one address are not reported (${keys(alerts) || 'none'})`);

    console.log('\n[4] many addresses, a few tries each');
    await clear();
    for (let i = 0; i < SIGNIN_TOTAL_MIN - 1; i++) await note('auth.login_fail', { ip: `198.51.100.${i % 250}`, email: `spread${i}@example.com` });   // eslint-disable-line no-await-in-loop
    alerts = await checkUnusualTraffic();
    assert(alerts.length === 0, `${SIGNIN_TOTAL_MIN - 1} in the hour is under the line`);
    await note('auth.login_fail', { ip: '198.51.100.251', email: 'one-more@example.com' });
    alerts = await checkUnusualTraffic();
    const t = find(alerts, 'signin_failures');
    assert(!!t && t.title === 'Failed sign-ins: 100 in the last hour' && /100 network addresses/.test(t.detail), `the hundredth reports it ("${t?.title}")`);
    assert(!find(alerts, 'signin_guessing'), 'and no single address is blamed');

    console.log('\n[5] right password, wrong code, again and again');
    await clear();
    const A = await mkUser('codes');
    const B = await mkUser('typo');
    for (let i = 0; i < TWO_STEP_ACCOUNT_MIN; i++) await note('auth.mfa_failed', { actor: A.id, actorEmail: A.email, ip: '203.0.113.30' });   // eslint-disable-line no-await-in-loop
    for (let i = 0; i < 3; i++) await note('auth.mfa_failed', { actor: B.id, actorEmail: B.email, ip: '203.0.113.31' });   // eslint-disable-line no-await-in-loop
    alerts = await checkUnusualTraffic();
    const c = find(alerts, 'two_step_guessing');
    assert(!!c && /1 account\b/.test(c.title) && c.detail.includes(`${A.email} (10)`) && !c.detail.includes(B.email), `the account with ten is named, the one with three is not ("${c?.title}")`);
    assert(/password/.test(c?.detail || '') && /Users/.test(c?.where || ''), 'and it says the password may be known to someone else');

    console.log('\n[6] changing things faster than a person can');
    await clear();
    const P = await mkUser('pace');
    await note('api.write_limit', { actor: P.id, actorEmail: P.email });
    alerts = await checkUnusualTraffic();
    const p = find(alerts, 'change_limit');
    assert(alerts.length === 1 && !!p && /1 account\b/.test(p.title) && p.detail.includes(P.email), `one refused account is reported by name ("${p?.title}")`);

    console.log('\n[7] only the last hour counts');
    await clear();
    for (let i = 0; i < 30; i++) await note('auth.login_fail', { ip: '203.0.113.40', email: `old${i}@example.com`, age: '90 minutes' });   // eslint-disable-line no-await-in-loop
    await note('api.write_limit', { actor: P.id, actorEmail: P.email, age: '2 hours' });
    alerts = await checkUnusualTraffic();
    assert(alerts.length === 0, `what happened ninety minutes ago is not reported again (${keys(alerts) || 'none'})`);

    console.log('\n[8] part of the hourly job');
    await clear();
    for (let i = 0; i < 15; i++) await note('auth.login_fail', { ip: '203.0.113.50', email: `list${i}@example.com` });   // eslint-disable-line no-await-in-loop
    await note('api.write_limit', { actor: P.id, actorEmail: P.email });
    for (let i = 0; i < 10; i++) await note('auth.mfa_failed', { actor: A.id, actorEmail: A.email });   // eslint-disable-line no-await-in-loop
    const all = await runOpsChecks();
    const mine = all.filter((a) => ['signin_guessing', 'two_step_guessing', 'change_limit'].includes(a.key));
    assert(mine.length === 3, `the hourly run includes all three (${keys(mine)})`);
    const html = renderOpsAlertEmail({ kind: 'started', alerts: mine.map((a) => ({ ...a, firstSeenAt: new Date() })) });
    const text = `${html.subject} ${html.html} ${html.text || ''}`;
    assert(!/[—–]/.test(mine.map((a) => `${a.title} ${a.detail} ${a.where}`).join(' ')), 'no em or en dashes in what the operator reads');
    assert(/Password guessing/.test(text) && /Changing things faster/.test(text), 'and the email carries the titles');
  } finally {
    await clear().catch(() => {});
    for (const id of userIds) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});   // eslint-disable-line no-await-in-loop
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
