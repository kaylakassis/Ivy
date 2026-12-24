// The nightly clean-up keeps going until the old rows are gone.
//
// It used to delete ONE batch of 5,000 rows per table per night. The
// rate limit table gains a row for every allowed public request, so
// with more than 5,000 requests a day it grew without limit (and the
// same for any other table that fills faster than that).
//
//   [1] a backlog several batches deep is cleared in one run; recent
//       rows are untouched
//   [2] a run that is out of time still takes one batch from each
//       table, says there is more, and the next run carries on
//   [3] a table that fails reports the error and does not stop the rest
//   [4] old rate limit rows can be found by age (index)
//
// Run: node --import ./tests/bootstrap.mjs ./tests/db-prune-drain.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';

process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron';
const mod = await import('../api/cron/db-prune.js');
const dbPrune = mod.default;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const KEY = `prune-drain:${S}`;

function mkRes() {
  return { statusCode: 200, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader() {}, json(o) { this.body = o; return this; }, end() { return this; } };
}
const cronReq = () => ({ method: 'POST', url: '/api/cron/db-prune', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
const count = async (key, old) => (await sql.query(
  `SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = $1 AND attempted_at ${old ? '<' : '>='} NOW() - INTERVAL '7 days'`, [key])).rows[0].n;
const fill = (key, n, age) => sql.query(
  `INSERT INTO rate_limits (key, attempted_at) SELECT $1, NOW() - $3::interval - (g || ' seconds')::interval FROM generate_series(1, $2) g`, [key, n, age]);

async function run() {
  await ensureSchemaApplied();
  const BATCH = mod.BATCH_LIMIT || 5000;

  console.log('\n[1] a backlog several batches deep');
  const BACKLOG = BATCH * 2 + 2345;
  await fill(KEY, BACKLOG, '8 days');
  await fill(KEY, 30, '1 hour');
  assert(await count(KEY, true) === BACKLOG && await count(KEY, false) === 30, `${BACKLOG} rate limit rows older than a week, 30 recent`);
  const res = mkRes();
  await dbPrune(cronReq(), res);
  const out = res.body?.results?.rateLimits || {};
  const left = await count(KEY, true);
  assert(res.statusCode === 200 && res.body?.ok === true, `the clean-up ran (${res.statusCode})`);
  assert(left === 0, `every old row is gone after one run (${left} left)`);
  assert(out.deleted >= BACKLOG && !out.more && !out.error, `reported: ${out.deleted} deleted, nothing left over`);
  assert(out.batches >= 3, `in ${out.batches} batches of ${BATCH}`);
  assert(await count(KEY, false) === 30, 'the recent rows are untouched');
  const others = Object.values(res.body?.results || {});
  assert(others.length >= 15 && others.every((t) => !t.error), `every other table was cleaned too (${others.length} tables, ${others.filter((t) => t.error).length} errors)`);

  console.log('\n[2] out of time');
  const pruneTable = mod.pruneTable;
  assert(typeof pruneTable === 'function', 'the per-table step can be run on its own');
  if (typeof pruneTable === 'function') {
    const K2 = `${KEY}:b`;
    await fill(K2, 250, '8 days');
    const where = `key = '${K2}' AND attempted_at < NOW() - INTERVAL '7 days'`;
    let r = await pruneTable('rate_limits', where, { deadline: Date.now() - 1, batchLimit: 100 });
    assert(r.deleted === 100 && r.batches === 1 && r.more === true, `with no time left it still takes one batch and says there is more (${JSON.stringify(r)})`);
    assert(await count(K2, true) === 150, 'the rest is still there for the next run');
    r = await pruneTable('rate_limits', where, { batchLimit: 100 });
    assert(r.deleted === 150 && r.batches === 2 && !r.more, `the next run finishes it (${JSON.stringify(r)})`);
    r = await pruneTable('rate_limits', where, { batchLimit: 100 });
    assert(r.deleted === 0 && r.batches === 1 && !r.more, 'and a run with nothing to do does one quick pass');
    // Exactly a whole number of batches: one more pass to find out it is done.
    await fill(K2, 200, '8 days');
    r = await pruneTable('rate_limits', where, { batchLimit: 100 });
    assert(r.deleted === 200 && r.batches === 3 && !r.more, `a backlog of exactly two batches ends cleanly (${JSON.stringify(r)})`);

    console.log('\n[3] a table that fails');
    const calls = [];
    const origErr = console.error; console.error = (...a) => calls.push(a.join(' '));
    r = await pruneTable('rate_limits', 'no_such_column < NOW()', { batchLimit: 100 });
    console.error = origErr;
    assert(!!r.error && r.deleted === 0 && r.table === 'rate_limits', `reports the error instead of throwing (${String(r.error).slice(0, 60)})`);
    assert(calls.some((c) => /db-prune/.test(c)), 'and logs it');
  }

  console.log('\n[4] finding old rows');
  const idx = (await sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'rate_limits' AND indexname = 'idx_rate_limits_attempted_at'`).rows[0];
  assert(!!idx && /\(attempted_at\)/.test(idx.indexdef), 'rate limit rows are indexed by age');

  await sql.query(`DELETE FROM rate_limits WHERE key LIKE $1`, [`${KEY}%`]);
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
