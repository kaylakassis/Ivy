// The backup and restore-check tools (scripts/backup-dump.mjs,
// scripts/restore-check.mjs, docs/backup-and-restore.md), run for real
// against scratch databases on the test Postgres server:
//
//   - a backup records exactly what is in it and does not change the source
//   - restoring it into an empty database reproduces every table, row count,
//     index and constraint
//   - the check notices a copy that is missing rows or tables
//   - it refuses anything that could overwrite data: a target that is not
//     empty, the database the backup came from, the app's own database, a
//     pooled address, a dump that was altered after it was taken
//   - restore tools newer than the database (PostgreSQL 17 tools, a 16
//     database) work: their one harmless complaint is not a failed restore,
//     and any other complaint still is
//
//   node --import ./tests/bootstrap.mjs tests/backup-restore.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describeDatabase, takeBackup, checkRestore, inspect, compareToManifest, measure, ageInWords, restoreErrors, BackupError } from '../scripts/_lib/backup.mjs';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const base = new URL(process.env.DATABASE_URL);
const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const names = { src: `ivy_bak_src_${tag}`, a: `ivy_bak_a_${tag}`, b: `ivy_bak_b_${tag}`, c: `ivy_bak_c_${tag}`, d: `ivy_bak_d_${tag}`,
  v: `ivy_bak_v_${tag}`, w: `ivy_bak_w_${tag}`, x: `ivy_bak_x_${tag}` };
const urlFor = (db) => { const u = new URL(base); u.pathname = `/${db}`; return u.toString(); };
const admin = new pg.Client({ connectionString: base.toString() });
const open = async (db) => { const c = new pg.Client({ connectionString: urlFor(db) }); await c.connect(); return c; };
const refusal = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const tableCount = async (db) => { const c = await open(db); try { return Number((await c.query("SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).rows[0].n); } finally { await c.end(); } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ivy-backup-test-'));

await admin.connect();
try {
  for (const db of Object.values(names)) await admin.query(`CREATE DATABASE ${db}`);

  // The source gets the app's real schema, the way a deploy applies it.
  const migrated = spawnSync(process.execPath, ['--import', path.join(ROOT, 'tests', 'bootstrap.mjs'), path.join(ROOT, 'scripts', 'migrate.mjs')],
    { env: { ...process.env, DATABASE_URL: urlFor(names.src) }, encoding: 'utf8' });
  if (migrated.status !== 0) throw new Error(`could not apply the schema to the scratch source: ${migrated.stderr.slice(-300)}`);
  const src = await open(names.src);
  const owner = (await src.query("INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Olive Owner') RETURNING id", [`bak-${tag}@example.com`])).rows[0].id;
  const wid = (await src.query("INSERT INTO workspaces (owner_id, name) VALUES ($1, 'Backup Studio') RETURNING id", [owner])).rows[0].id;
  for (let i = 1; i <= 7; i++) await src.query("INSERT INTO clients (workspace_id, name, email, stage) VALUES ($1, $2, $3, 'active')", [wid, `Client ${i}`, `c${i}-${tag}@example.com`]);
  for (let i = 1; i <= 3; i++) await src.query("INSERT INTO invoices (workspace_id, client_name, number, status, items) VALUES ($1, 'Client 1', $2, 'sent', '[]'::jsonb)", [wid, `INV-${i}`]);
  const before = await measure(src);

  console.log('\n[1] reading a connection address');
  const d = describeDatabase('postgresql://someone:s3cret@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb?sslmode=require');
  assert(d.host === 'ep-cool-name-123456.us-east-2.aws.neon.tech' && d.database === 'neondb' && d.pooled === false, 'host and database are read from a direct address');
  assert(!JSON.stringify(d).includes('s3cret'), 'the password is not kept in the description');
  assert(describeDatabase('postgresql://u:p@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/neondb').pooled === true, 'a pooled address is recognised');
  assert((await refusal(async () => describeDatabase('https://example.com/db'))) instanceof BackupError, 'an address that is not a database is refused');
  assert(ageInWords('2026-01-01T00:00:00Z', new Date('2026-01-01T00:45:00Z')) === '45 minutes' && ageInWords('2026-01-01T00:00:00Z', new Date('2026-01-04T00:00:00Z')) === '3 days', 'ages read in minutes, hours or days');

  console.log('\n[2] taking a backup');
  const now = new Date('2026-12-27T10:11:12Z');
  const { dumpPath, manifestPath, manifest } = await takeBackup({ sourceUrl: urlFor(names.src), dir, now });
  assert(path.basename(dumpPath) === 'ivy-20261227T101112Z.dump' && fs.statSync(dumpPath).size > 1000, 'a dump file named for the moment it was taken is written');
  assert(fs.existsSync(manifestPath) && manifest.dump.bytes === fs.statSync(dumpPath).size && /^[0-9a-f]{64}$/.test(manifest.dump.sha256), 'a manifest beside it records the size and checksum');
  assert(manifest.tables.users === 1 && manifest.tables.workspaces === 1 && manifest.tables.clients === 7 && manifest.tables.invoices === 3, 'the manifest counts the rows in each table exactly');
  assert(Object.keys(manifest.tables).length > 100 && manifest.totalRows === Object.values(manifest.tables).reduce((a, b) => a + b, 0), 'every table is listed, with a total');
  assert(manifest.newest.clients && manifest.newest.invoices && manifest.indexes > 100 && manifest.constraints > 100, 'it records the newest row per table and the structure to rebuild');
  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  assert(!manifestText.includes(base.password) || !base.password, 'the password is not written to the manifest');
  assert(manifest.source.database === names.src && manifest.source.host === base.hostname, 'it records which database it came from');
  const after = await measure(src);
  assert(JSON.stringify(after) === JSON.stringify(before), 'the source database is left exactly as it was');
  let e = await refusal(() => takeBackup({ sourceUrl: urlFor(names.src), dir, now }));
  assert(e instanceof BackupError && /already exists/.test(e.message), 'an existing backup file is never overwritten');
  e = await refusal(() => takeBackup({ sourceUrl: 'postgresql://u:p@ep-x-pooler.us-east-2.aws.neon.tech/neondb', dir }));
  assert(e instanceof BackupError && /pooled/.test(e.message), 'a pooled source address is refused with what to use instead');
  // Rows written after the backup are not in it, and the manifest says so.
  await src.query("INSERT INTO clients (workspace_id, name, email, stage) VALUES ($1, 'Late Client', $2, 'active')", [wid, `late-${tag}@example.com`]);

  console.log('\n[3] restoring it into an empty database');
  let r = await checkRestore({ dumpPath, targetUrl: urlFor(names.a) });
  assert(r.ok === true && r.problems.length === 0, `the restored copy matches the backup exactly${r.problems.length ? `: ${r.problems.slice(0, 3).join('; ')}` : ''}`);
  assert(r.measured.tables.clients === 7 && r.measured.tables.invoices === 3 && r.measured.tables.users === 1, 'the rows are there, as of the moment of the backup (not the later one)');
  assert(r.measured.indexes === manifest.indexes && r.measured.constraints === manifest.constraints && r.measured.brokenIndexes === 0, 'every index and constraint was rebuilt');
  assert(typeof r.restoreSeconds === 'number' && r.restoreSeconds >= 0, 'it reports how long the restore took');
  const copy = await open(names.a);
  const got = (await copy.query('SELECT c.name FROM clients c JOIN workspaces w ON w.id = c.workspace_id JOIN users u ON u.id = w.owner_id WHERE u.email = $1 ORDER BY c.name', [`bak-${tag}@example.com`])).rows;
  assert(got.length === 7 && got[0].name === 'Client 1', 'the data in the copy is readable and linked up');

  console.log('\n[4] refusing anything that could overwrite data');
  e = await refusal(() => checkRestore({ dumpPath, targetUrl: urlFor(names.a) }));
  assert(e instanceof BackupError && /already has \d+ tables/.test(e.message) && /never deletes/.test(e.message), 'a target that already has tables is refused');
  assert((await copy.query('SELECT COUNT(*)::int AS n FROM clients')).rows[0].n === 7, 'and that target is left untouched');
  e = await refusal(() => checkRestore({ dumpPath, targetUrl: urlFor(names.src) }));
  assert(e instanceof BackupError && /the database this backup was taken from/.test(e.message), 'the database the backup came from is refused');
  e = await refusal(() => checkRestore({ dumpPath, targetUrl: urlFor(names.b), protect: [urlFor(names.b)] }));
  assert(e instanceof BackupError && /the database the app is using/.test(e.message) && (await tableCount(names.b)) === 0, "the app's own database is refused");
  e = await refusal(() => checkRestore({ dumpPath, targetUrl: 'postgresql://u:p@ep-x-pooler.us-east-2.aws.neon.tech/scratch' }));
  assert(e instanceof BackupError && /pooled/.test(e.message), 'a pooled target address is refused');
  const damaged = path.join(dir, 'damaged.dump');
  fs.copyFileSync(dumpPath, damaged);
  fs.appendFileSync(damaged, 'x');
  e = await refusal(() => checkRestore({ dumpPath: damaged, manifestPath, targetUrl: urlFor(names.b) }));
  assert(e instanceof BackupError && /does not match its manifest/.test(e.message) && (await tableCount(names.b)) === 0, 'a dump altered after the backup is refused and nothing is restored');
  e = await refusal(() => checkRestore({ dumpPath, manifestPath: path.join(dir, 'missing.json'), targetUrl: urlFor(names.b) }));
  assert(e instanceof BackupError && /manifest/.test(e.message), 'a dump with no manifest is refused');

  console.log('\n[5] noticing a copy that is not the backup');
  assert(compareToManifest(manifest, r.measured).length === 0, 'an exact copy has no differences');
  await copy.query("DELETE FROM clients WHERE name = 'Client 7'");
  await copy.query('DROP TABLE invoices CASCADE');
  const diff = compareToManifest(manifest, await measure(copy));
  assert(diff.some((p) => /table clients has 6 rows, the backup had 7/.test(p)), 'a table with rows missing is named, with both counts');
  assert(diff.some((p) => /table invoices is missing/.test(p)), 'a missing table is named');
  assert(diff.some((p) => /indexes, the backup had/.test(p)) && diff.some((p) => /constraints, the backup had/.test(p)), 'missing indexes and constraints are reported');
  let look = await inspect({ url: urlFor(names.a), manifestPath });
  assert(look.differences.length === diff.length && look.measured.tables.clients === 6, 'inspecting a copy against a manifest lists the same differences');
  // A copy made without its constraints can hold rows that point at nothing.
  const loose = await open(names.c);
  await loose.query('CREATE TABLE users (id int PRIMARY KEY, email text); CREATE TABLE workspaces (id int PRIMARY KEY, owner_id int); CREATE TABLE clients (id int PRIMARY KEY, workspace_id int)');
  await loose.query("INSERT INTO users VALUES (1, 'a@example.com'), (2, 'A@example.com'); INSERT INTO workspaces VALUES (1, 1), (2, 99); INSERT INTO clients VALUES (1, 1), (2, 7), (3, 8)");
  look = await inspect({ url: urlFor(names.c) });
  assert(look.ok === false && look.problems.includes('1 businesses whose owner account is missing') && look.problems.includes('2 clients that belong to no business')
    && look.problems.includes('1 accounts that share an email address'), `a copy with orphaned or duplicated records fails inspection (${look.problems.join('; ')})`);
  assert((await loose.query('SELECT COUNT(*)::int AS n FROM clients')).rows[0].n === 3, 'inspection changes nothing');
  await loose.end();
  await copy.end();
  await src.end();

  console.log('\n[6] restore tools newer than the database');
  // What PostgreSQL 17's pg_restore prints against a PostgreSQL 16 database:
  // it starts by switching off a setting 16 does not have. Nothing is lost.
  const NEWER = 'pg_restore: while PROCESSING TOC:\npg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"\nCommand was: SET transaction_timeout = 0;\n';
  const REAL = 'pg_restore: from TOC entry 221; 1259 16402 TABLE clients ivy\npg_restore: error: could not execute query: ERROR:  relation "clients" already exists\nCommand was: CREATE TABLE public.clients (\n    id uuid NOT NULL\n);\n';
  let parsed = restoreErrors(`${NEWER}pg_restore: warning: errors ignored on restore: 1\n`);
  assert(parsed.errors.length === 1 && parsed.errors[0].harmless === true && parsed.ignoredCount === 1, 'the setting an older database does not have is recognised as harmless');
  parsed = restoreErrors(`${NEWER}${REAL}pg_restore: warning: errors ignored on restore: 2\n`);
  assert(parsed.errors.length === 2 && parsed.errors[0].harmless && !parsed.errors[1].harmless && /relation "clients" already exists/.test(parsed.errors[1].message) && parsed.ignoredCount === 2, 'any other complaint is not');
  assert(restoreErrors('pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "x"\nCommand was: ALTER DATABASE app SET x = 1;\n').errors[0].harmless === false
    && restoreErrors('pg_restore: error: connection to server at "h" failed: FATAL:  password authentication failed\n').errors[0].harmless === false
    && restoreErrors('').errors.length === 0 && restoreErrors(null).ignoredCount === null, 'only a plain SET of an unknown setting counts as harmless');
  // The real restore runs, then reports what the newer tool would have.
  const realRestore = (tool, args, { password }) => {
    const out = spawnSync(tool, args, { env: { ...process.env, PGPASSWORD: password }, encoding: 'utf8' });
    return { status: out.status, stderr: out.stderr || '' };
  };
  // What the tool on this machine printed itself is left out: where it is
  // already newer than the database (CI) it makes the same complaint for
  // real, and the pretend one must not be counted on top of it. The last
  // check in this section covers this machine's tool as it is.
  const reporting = (extra) => async (tool, args, o) => { realRestore(tool, args, o); return { status: 1, stderr: extra }; };
  r = await checkRestore({ dumpPath, targetUrl: urlFor(names.v), runImpl: reporting(`${NEWER}pg_restore: warning: errors ignored on restore: 1\n`) });
  assert(r.ok === true && r.problems.length === 0 && r.measured.tables.clients === 7 && r.measured.indexes === manifest.indexes, `a newer tool's harmless complaint does not fail a restore that is in fact complete${r.problems.length ? `: ${r.problems[0]}` : ''}`);
  assert(r.notes.length === 1 && /newer than this database/.test(r.notes[0]), 'and the result says it happened');
  r = await checkRestore({ dumpPath, targetUrl: urlFor(names.w), runImpl: reporting(`${NEWER}${REAL}pg_restore: warning: errors ignored on restore: 2\n`) });
  assert(r.ok === false && r.problems.length === 1 && /relation "clients" already exists/.test(r.problems[0]) && !/transaction_timeout/.test(r.problems[0]), 'a real error beside it still fails the check, and is the one reported');
  r = await checkRestore({ dumpPath, targetUrl: urlFor(names.x), runImpl: async () => ({ status: 1, stderr: `${NEWER}pg_restore: warning: errors ignored on restore: 5\n` }) });
  assert(r.ok === false && /5 errors, not all of which could be read/.test(r.problems[0]), 'more errors than could be read fails the check');
  r = await checkRestore({ dumpPath, targetUrl: urlFor(names.x), runImpl: async () => ({ status: 1, stderr: '' }) });
  assert(r.ok === false && /no message/.test(r.problems[0]), 'a tool that fails without saying why fails the check');
  const direct = await checkRestore({ dumpPath, targetUrl: urlFor(names.x) });
  assert(direct.ok === true && direct.problems.length === 0, `with the tools on this machine the restore is exact (${direct.tool})`);

  console.log('\n[7] the commands');
  const cli = (script, args, env) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args],
    { env: { ...process.env, BACKUP_SOURCE_URL: '', RESTORE_TARGET_URL: '', ...env }, encoding: 'utf8' });
  let c = cli('backup-dump.mjs', [], {});
  assert(c.status === 2 && /Set BACKUP_SOURCE_URL/.test(c.stderr), 'backup-dump says what to set when no address is given');
  c = cli('restore-check.mjs', ['--dump', dumpPath], {});
  assert(c.status === 2 && /Set RESTORE_TARGET_URL/.test(c.stderr), 'restore-check says what to set when no address is given');
  const out2 = path.join(dir, 'cli');
  c = cli('backup-dump.mjs', ['--out', out2], { BACKUP_SOURCE_URL: urlFor(names.src) });
  const made = fs.existsSync(out2) ? fs.readdirSync(out2).find((f) => f.endsWith('.dump')) : null;
  assert(c.status === 0 && made && /8 rows|rows in \d+ tables/.test(c.stdout) && /Next:/.test(c.stdout), 'backup-dump takes a backup and says what to do next');
  c = cli('restore-check.mjs', ['--dump', path.join(out2, made || 'none')], { RESTORE_TARGET_URL: urlFor(names.d) });
  assert(c.status === 0 && /PASS: this backup restores to an exact, intact copy\./.test(c.stdout) && /every count matches the backup/.test(c.stdout), 'restore-check restores it and passes');
  c = cli('restore-check.mjs', ['--dump', path.join(out2, made || 'none')], { RESTORE_TARGET_URL: urlFor(names.d) });
  assert(c.status === 1 && /Refused/.test(c.stderr), 'run a second time into the same database, it refuses and exits with an error');
  c = cli('restore-check.mjs', ['--dump', path.join(out2, made || 'none')], { RESTORE_TARGET_URL: urlFor(names.b), DATABASE_URL: urlFor(names.b) });
  assert(c.status === 1 && /the database the app is using/.test(c.stderr), "it refuses the database in DATABASE_URL");
  c = cli('restore-check.mjs', ['--inspect'], { RESTORE_TARGET_URL: urlFor(names.d) });
  assert(c.status === 0 && /PASS: the copy is intact\./.test(c.stdout) && /Most recent rows/.test(c.stdout), 'restore-check --inspect describes a copy and passes it');
  c = cli('restore-check.mjs', ['--inspect'], { RESTORE_TARGET_URL: urlFor(names.c) });
  assert(c.status === 1 && /FAIL: the copy has problems/.test(c.stdout), 'and fails a copy with problems');
  const everything = [c.stdout, c.stderr].join('');
  assert(!base.password || !everything.includes(`:${base.password}@`), 'no command prints the database password');
} catch (e) {
  fail++;
  console.log('  ✗ the run stopped early:', String(e?.stack || e).split('\n').slice(0, 4).join(' / '));
} finally {
  for (const db of Object.values(names)) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
  await admin.end();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
