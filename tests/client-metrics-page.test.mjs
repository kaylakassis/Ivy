// The Clients screen asks for the figures of the rows it shows.
//
// The list itself is paged (50 at a time), but the chips beside each row
// (sessions left, monthly payment, due date, 30-day revenue) came from
// /api/clients/metrics?all=1: every package, membership and unpaid or
// recently paid invoice of the whole client book, read and sent each time
// the screen opened. With thousands of clients that is the slowest thing
// on the screen and it grows with the business.
//
//   [1] ?ids=a,b,c answers for just those clients, with the same figures
//       ?all=1 gives for them
//   [2] only this business's clients: another business's id is simply
//       not in the answer; junk is ignored; the list is capped
//   [3] ?id= and ?all=1 still work (app versions already installed)
//   [4] the screen asks by id, a page at a time
//
// Run: node --import ./tests/bootstrap.mjs ./tests/client-metrics-page.test.mjs
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import * as mod from '../api/clients/metrics.js';
import { loadMissingMetrics, metricsRequests, METRICS_PER_REQUEST } from '../src/features/clients/metricsPaging.js';

const handler = mod.default;
const MAX_IDS = mod.MAX_IDS || 100;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const HOST = 'localhost:3000';
const userIds = [];

function mkRes() {
  return { statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; },
    writeHead(c) { this.statusCode = c; return this; } };
}
async function get(userId, query) {
  const req = { method: 'GET', url: '/api/clients/metrics', query, headers: { host: HOST, origin: `http://${HOST}`, 'x-real-ip': '198.51.100.47', ...(userId ? { cookie: `ivy_session=${signSession(userId)}` } : {}) } };
  const res = mkRes(); res.req = req;
  const origErr = console.error; console.error = () => {};
  try { await handler(req, res); } finally { console.error = origErr; }
  const body = typeof res.body === 'string' ? (() => { try { return JSON.parse(res.body); } catch { return res.body; } })() : res.body;
  return { status: res.statusCode, body };
}
async function mkBusiness(tag) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`cmp-${tag}-${S}@example.com`}, 'x', ${`${tag} Owner`}, NOW(), '2026-11-28', NOW()) RETURNING id`).rows[0].id;
  userIds.push(uid);
  const ws = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end) VALUES (${uid}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  return { uid, ws };
}
const mkClient = async (ws, name) => (await sql`INSERT INTO clients (workspace_id, name) VALUES (${ws}, ${name}) RETURNING id`).rows[0].id;
// The answer is a map keyed by client id, and the endpoint reads the ids
// with no ORDER BY, so the order of the keys is whatever the database
// happens to return (it can differ between ?all=1 and ?ids=). Compare the
// contents, not the order.
const canon = (v) => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
  : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

async function run() {
  await ensureSchemaApplied();
  const A = await mkBusiness('a'), B = await mkBusiness('b');
  const c1 = await mkClient(A.ws, 'Pack Person');
  const c2 = await mkClient(A.ws, 'Member Person');
  const c3 = await mkClient(A.ws, 'Owes Person');
  const c4 = await mkClient(A.ws, 'Quiet Person');
  const c5 = await mkClient(A.ws, 'Paid Person');
  const x1 = await mkClient(B.ws, 'Someone Else');
  await sql`INSERT INTO client_packages (workspace_id, client_id, name, credits_total, credits_remaining, status) VALUES (${A.ws}, ${c1}, '5 pack', 5, 3, 'active')`;
  await sql`INSERT INTO client_memberships (workspace_id, client_id, membership_name, price_cents, interval, status, current_period_end)
            VALUES (${A.ws}, ${c2}, 'Monthly', 5000, 'month', 'active', NOW() + INTERVAL '12 days')`;
  await sql`INSERT INTO invoices (workspace_id, client_id, number, status, total, due_date) VALUES (${A.ws}, ${c3}, ${`M-1-${S}`}, 'sent', 80, CURRENT_DATE + 4)`;
  await sql`INSERT INTO invoices (workspace_id, client_id, number, status, total, paid_amount, paid_at) VALUES (${A.ws}, ${c5}, ${`M-2-${S}`}, 'paid', 140, 140, NOW() - INTERVAL '5 days')`;
  await sql`INSERT INTO client_packages (workspace_id, client_id, name, credits_total, credits_remaining, status) VALUES (${B.ws}, ${x1}, '10 pack', 10, 9, 'active')`;

  console.log('\n[1] just the clients asked for');
  const all = await get(A.uid, { all: '1' });
  const ref = all.body?.metrics || {};
  assert(all.status === 200 && Object.keys(ref).length === 5 && ref[c1]?.sessionsLeft === 3 && ref[c2]?.monthlyPaymentCents === 5000
    && ref[c3]?.dueDateKind === 'invoice' && ref[c5]?.revenue30dCents === 14000, 'the whole-book answer, for comparison: five clients with their figures');
  let r = await get(A.uid, { ids: `${c1},${c3}` });
  assert(r.status === 200 && same(Object.keys(r.body?.metrics || {}).sort(), [c1, c3].sort()), `asking for two clients answers for those two (${r.status}, ${Object.keys(r.body?.metrics || {}).length})`);
  assert(same(r.body?.metrics?.[c1], ref[c1]) && same(r.body?.metrics?.[c3], ref[c3]), 'with exactly the figures the whole-book answer has for them');
  r = await get(A.uid, { ids: [c1, c2, c3, c4, c5].join(',') });
  assert(r.status === 200 && same(r.body?.metrics, ref) , 'asking for all five by id gives the same as the whole book');
  assert(r.body?.metrics?.[c4] && r.body.metrics[c4].sessionsLeft === 0 && r.body.metrics[c4].dueDate === null, 'a client with nothing yet gets zeros, not a gap');
  r = await get(A.uid, { ids: `${c2}, ${c2.toUpperCase()},${c2}` });
  assert(r.status === 200 && same(Object.keys(r.body?.metrics || {}), [c2]) && r.body.metrics[c2].monthlyPaymentCents === 5000, 'the same client twice (any letter case, with spaces) is answered once');
  r = await get(A.uid, { ids: '' });
  assert(r.status === 200 && same(r.body?.metrics, {}), `an empty list is an empty answer (${r.status})`);

  console.log('\n[2] only this business\'s clients');
  r = await get(A.uid, { ids: `${c1},${x1}` });
  assert(r.status === 200 && same(Object.keys(r.body?.metrics || {}), [c1]), 'another business\'s client is not in the answer');
  r = await get(A.uid, { ids: x1 });
  assert(r.status === 200 && same(r.body?.metrics, {}), 'asked for on its own: nothing, and no hint that it exists');
  r = await get(B.uid, { ids: `${x1},${c1},${c2}` });
  assert(r.status === 200 && same(Object.keys(r.body?.metrics || {}), [x1]) && r.body.metrics[x1].sessionsLeft === 9, 'and the same the other way round');
  r = await get(A.uid, { ids: `nonsense,${c5},'; DROP TABLE clients; --,123` });
  assert(r.status === 200 && same(Object.keys(r.body?.metrics || {}), [c5]), `anything that is not a client id is ignored (${r.status})`);
  const many = Array.from({ length: MAX_IDS }, () => crypto.randomUUID());
  r = await get(A.uid, { ids: [...many.slice(1), c1].join(',') });
  assert(r.status === 200 && same(Object.keys(r.body?.metrics || {}), [c1]), `${MAX_IDS} at a time is fine`);
  r = await get(A.uid, { ids: [...many, c1].join(',') });
  assert(r.status === 400 && /at most/i.test(r.body?.error || ''), `${MAX_IDS + 1} is refused (${r.status})`);
  r = await get(null, { ids: c1 });
  assert(r.status === 401, `signed out: refused (${r.status})`);

  console.log('\n[3] the older ways still work');
  r = await get(A.uid, { id: c1 });
  assert(r.status === 200 && same(r.body?.metrics, ref[c1]), 'one client by ?id=');
  r = await get(A.uid, { id: x1 });
  assert(r.status === 404, `another business's client by ?id= is not found (${r.status})`);
  r = await get(A.uid, { id: 'not-an-id' });
  assert(r.status === 404, `a malformed ?id= is not found rather than a server error (${r.status})`);
  r = await get(A.uid, {});
  assert(r.status === 400, 'no question at all is refused');
  r = await get(A.uid, { all: '1' });
  assert(r.status === 200 && same(r.body?.metrics, ref), '?all=1 answers as before');

  console.log('\n[4] the screen asks a page at a time');
  const screen = fs.readFileSync(new URL('../src/features/clients/Clients.jsx', import.meta.url), 'utf8');
  assert(/loadMissingMetrics\(/.test(screen) && !/clients\/metrics\?all=1/.test(screen), 'the Clients screen no longer asks for the whole client book');
  assert(METRICS_PER_REQUEST > 0 && METRICS_PER_REQUEST <= MAX_IDS, `it asks for ${METRICS_PER_REQUEST} at a time, within what the server takes (${MAX_IDS})`);
  // The screen's own loader, against the real endpoint.
  const asked = [];
  const viaApi = async (path) => {
    asked.push(path);
    const q = Object.fromEntries(new URL(`http://x/api${path}`).searchParams);
    const out = await get(A.uid, q);
    if (out.status !== 200) throw new Error(`HTTP ${out.status}`);
    return out.body;
  };
  let shown = {};
  const loaded = new Set();
  const load = (args) => loadMissingMetrics(args).catch((e) => `failed: ${e.message}`);
  const page1 = [c1, c2, c3];
  let made = await load({ ids: page1, loaded, get: viaApi, onMetrics: (m) => { shown = { ...shown, ...m }; } });
  assert(made === 1 && asked.length === 1 && /\?ids=/.test(asked[0]) && page1.every((id) => asked[0].includes(id)) && !asked[0].includes(c4),
    'opening the screen: one request, for the rows on the first page');
  assert(same(shown[c1], ref[c1]) && same(shown[c2], ref[c2]) && same(shown[c3], ref[c3]) && !shown[c4], 'and the chips get the right figures');
  made = await load({ ids: [...page1, c4, c5], loaded, get: viaApi, onMetrics: (m) => { shown = { ...shown, ...m }; } });
  assert(made === 1 && asked.length === 2 && asked[1].includes(c4) && asked[1].includes(c5) && !page1.some((id) => asked[1].includes(id)),
    '"Show more": one request, for the new rows only');
  assert(same(shown, ref), 'after which every row has its figures');
  made = await load({ ids: [...page1, c4, c5], loaded, get: viaApi, onMetrics: () => {} });
  assert(made === 0 && asked.length === 2, 'nothing new on screen: no request at all');
  // Shapes the loader has to cope with.
  const ids250 = Array.from({ length: 250 }, () => crypto.randomUUID());
  const reqs = metricsRequests(ids250, new Set());
  assert(reqs.length === 3 && reqs[0].length === 100 && reqs[2].length === 50 && reqs.flat().join() === ids250.join(), 'a long list is asked for in order, 100 at a time');
  assert(same(metricsRequests(['tmp-1', undefined, c1, c1, 'x'], new Set()), [[c1]]), 'a row that is not saved yet (no real id) is left out, and a repeated row is asked for once');
  assert(same(metricsRequests([c1, c2], new Set([c1])), [[c2]]) && same(metricsRequests([], new Set()), []), 'rows that already have figures are skipped');
  // A request that fails is asked for again; an answer that arrives after
  // the screen has moved on is not used and is asked for again.
  const l2 = new Set();
  let threw = null;
  try { await loadMissingMetrics({ ids: [c1], loaded: l2, get: async () => { throw new Error('offline'); }, onMetrics: () => {} }); } catch (e) { threw = e; }
  assert(threw?.message === 'offline' && l2.size === 0, 'a failed request leaves the rows to be asked for again');
  let used = 0;
  await load({ ids: [c1], loaded: l2, get: viaApi, isLive: () => false, onMetrics: () => { used += 1; } });
  assert(used === 0 && l2.size === 0, 'an answer that arrives after the list has changed is not applied');
  await load({ ids: [c1], loaded: l2, get: viaApi, onMetrics: () => { used += 1; } });
  assert(used === 1 && l2.has(c1), 'and the next load picks those rows up');

  for (const id of userIds) await sql`DELETE FROM users WHERE id = ${id}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
