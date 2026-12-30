// The assistant's create_service, create_package, create_product, forget
// and complete_task tools used to run the moment the model called them. A
// service or package is public as soon as it exists, so text planted in a
// booking note could have had one added at a chosen price. They now wait
// for the owner's Approve like every other change clients can see.
//   [1] each call is held: a card with a readable summary, nothing changed
//   [2] a call that could never run is refused before any card
//   [3] Approve (POST /api/ivy/approve) runs exactly what the card said
//   [4] forget removes what its card listed, and only that
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-ivy-approval-creates.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { executeIvyTool, runApprovedTool, SENSITIVE_TOOLS } from '../api/_lib/ivyTools.js';
import approve from '../api/ivy/approve.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const users = [];

function mockRes() {
  return { statusCode: 200, headers: {}, body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { if (s !== undefined) { try { this.body = JSON.parse(s); } catch { this.body = s; } } return this; } };
}
async function tapApprove(userId, id) {
  const r = mockRes();
  if (!id) { r.statusCode = 0; return r; }
  await approve({ method: 'POST', url: '/api/ivy/approve', query: {}, body: { id },
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-forwarded-for': '203.0.113.78', cookie: `ivy_session=${signSession(userId)}` } }, r);
  return r;
}
const count = async (table, ws) => Number((await sql.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE workspace_id = $1`, [ws])).rows[0].n);
// No AI vendor or model name, no long dashes, in anything the owner reads.
const plain = (t) => !/[\u2013\u2014]/.test(t) && !/\b(claude|anthropic|openai|gpt|gemini|llm)\b/i.test(t);

async function run() {
  await ensureSchemaApplied();
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`ivy-creates-${S}@example.com`}, 'x', 'Owner', NOW()) RETURNING id`).rows[0];
  users.push(u.id);
  const ws = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.id}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const session = (await sql`INSERT INTO ivy_sessions (workspace_id, title) VALUES (${ws}, 'Creates test') RETURNING id`).rows[0].id;
  const ctx = { workspaceId: ws, userId: u.id, sessionId: session };
  const task = (await sql`INSERT INTO tasks (workspace_id, title) VALUES (${ws}, 'Order new towels') RETURNING id`).rows[0].id;
  await runApprovedTool('remember', { fact: 'Rates go up 10% in March' }, ctx);
  await runApprovedTool('remember', { fact: 'Busy season is December' }, ctx);
  await runApprovedTool('remember', { fact: 'Rates for students are half' }, ctx);
  const memories = () => count('ivy_memory', ws);

  console.log('\n[1] each call is held for the owner');
  for (const t of ['create_service', 'create_package', 'create_product', 'forget', 'complete_task']) {
    assert(SENSITIVE_TOOLS.has(t), `${t} is on the approval list`);
  }
  const held = {};
  const calls = {
    create_service: { name: 'Free consult (planted)', duration_minutes: 30, price: 1, confirm: true },
    create_package: { name: 'Ten pack', session_count: 10, price: 500, expiry_days: 90 },
    create_product: { name: 'Hair oil', price: 18.5 },
    forget: { about: 'rates' },
    complete_task: { task_id: task },
  };
  for (const [tool, args] of Object.entries(calls)) {
    held[tool] = await executeIvyTool(tool, args, ctx);
    assert(held[tool]?.needs_confirmation === true && !!held[tool].pending_id, `${tool}: a card, not a result`);
  }
  assert(await count('services', ws) === 0 && await count('packages', ws) === 0 && await count('products', ws) === 0, 'nothing was created');
  assert(await memories() === 3, `no note was removed (${await memories()})`);
  assert((await sql`SELECT done FROM tasks WHERE id = ${task}`).rows[0].done === false, 'the task is still open');
  const sum = (t) => String(held[t]?.summary || '');
  assert(/Free consult \(planted\)/.test(sum('create_service')) && /30 minutes/.test(sum('create_service')) && /\$1\.00/.test(sum('create_service')) && /booking page/.test(sum('create_service')),
    `service card says name, length, price and that it is public (${sum('create_service')})`);
  assert(/Ten pack/.test(sum('create_package')) && /10 sessions/.test(sum('create_package')) && /\$500\.00/.test(sum('create_package')), `package card says what and how much (${sum('create_package')})`);
  assert(/Hair oil/.test(sum('create_product')) && /\$18\.50/.test(sum('create_product')), `product card says what and how much (${sum('create_product')})`);
  assert(/these 2 notes/.test(sum('forget')) && /10% in March/.test(sum('forget')) && /students/.test(sum('forget')) && !/December/.test(sum('forget')), `forget card lists the notes that would go (${sum('forget').replace(/\n/g, ' | ')})`);
  assert(/Order new towels/.test(sum('complete_task')), `task card names the task (${sum('complete_task')})`);
  assert(Object.keys(calls).every((t) => sum(t) && plain(sum(t)) && !/^Run /.test(sum(t))), 'every card is in plain words');

  console.log('\n[2] a call that could never run gets its reason, not a card');
  const cards = async () => Number((await sql`SELECT COUNT(*)::int AS n FROM ivy_pending_actions WHERE workspace_id = ${ws}`).rows[0].n);
  const before = await cards();
  let r = await executeIvyTool('create_service', { name: '  ', price: 10 }, ctx);
  assert(!!r.error && !r.needs_confirmation, `service with no name (${r.error})`);
  r = await executeIvyTool('create_package', { name: 'X', session_count: 0, price: 10 }, ctx);
  assert(!!r.error && !r.needs_confirmation, `package with no sessions (${r.error})`);
  r = await executeIvyTool('create_product', { name: 'X', price: -5 }, ctx);
  assert(!!r.error && !r.needs_confirmation, `product with a negative price (${r.error})`);
  r = await executeIvyTool('forget', { about: 'nothing says this' }, ctx);
  assert(!!r.error && !r.needs_confirmation, `forget with no matching note (${r.error})`);
  r = await executeIvyTool('complete_task', { task_id: '00000000-0000-4000-8000-000000000000' }, ctx);
  assert(!!r.error && !r.needs_confirmation, `a task that is not theirs (${r.error})`);
  assert(await cards() === before, 'and no card was stored for any of them');

  console.log('\n[3] Approve runs what the card said');
  let a = await tapApprove(u.id, held.create_service.pending_id);
  const svc = (await sql`SELECT name, duration_minutes, price, visibility FROM services WHERE workspace_id = ${ws}`).rows;
  assert(a.statusCode === 200 && svc.length === 1 && svc[0].name === 'Free consult (planted)' && Number(svc[0].price) === 1 && svc[0].duration_minutes === 30, `the service exists after the tap (${a.statusCode})`);
  a = await tapApprove(u.id, held.create_service.pending_id);
  assert(a.statusCode === 409 && await count('services', ws) === 1, `a second tap makes no second service (${a.statusCode})`);
  a = await tapApprove(u.id, held.create_package.pending_id);
  assert(a.statusCode === 200 && await count('packages', ws) === 1, `the package exists after the tap (${a.statusCode})`);
  a = await tapApprove(u.id, held.create_product.pending_id);
  assert(a.statusCode === 200 && await count('products', ws) === 1, `the product exists after the tap (${a.statusCode})`);
  a = await tapApprove(u.id, held.complete_task.pending_id);
  assert(a.statusCode === 200 && (await sql`SELECT done FROM tasks WHERE id = ${task}`).rows[0].done === true, `the task is done after the tap (${a.statusCode})`);

  console.log('\n[4] forget removes what its card listed');
  a = await tapApprove(u.id, held.forget.pending_id);
  const left = (await sql`SELECT content FROM ivy_memory WHERE workspace_id = ${ws}`).rows.map((x) => x.content);
  assert(a.statusCode === 200 && left.length === 1 && /December/.test(left[0]), `the two notes are gone, the other stays (${a.statusCode}, ${left.length} left)`);
  // A phrase with % in it means that character, not "everything".
  await runApprovedTool('remember', { fact: 'Tips are 20% on average' }, ctx);
  r = await executeIvyTool('forget', { about: '%' }, ctx);
  assert(r.needs_confirmation === true && /this note/.test(r.summary) && /20%/.test(r.summary), `"%" is held with one note on the card (${String(r.summary || r.error || JSON.stringify(r)).replace(/\n/g, ' | ')})`);
  a = await tapApprove(u.id, r.pending_id);
  assert(a.statusCode === 200 && await memories() === 1, `and removes that one note only (${await memories()} left)`);
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
