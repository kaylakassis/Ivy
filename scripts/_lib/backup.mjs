// Backup and restore-check logic, shared by scripts/backup-dump.mjs,
// scripts/restore-check.mjs and tests/backup-restore.test.mjs.
// The procedure these serve is docs/backup-and-restore.md.
//
// Two rules run through all of it:
//   - The source database is only ever read.
//   - The restore target must be a different, empty database. Nothing here
//     drops, truncates or overwrites anything, so pointing it at the wrong
//     place is refused and harmless.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import pg from 'pg';

export class BackupError extends Error {}

// What a connection address points at, without its password.
export function describeDatabase(url) {
  let u;
  try { u = new URL(url); } catch { throw new BackupError('That is not a database address. It should start with postgres:// or postgresql://'); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new BackupError('That is not a database address. It should start with postgres:// or postgresql://');
  const database = decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres';
  return {
    host: u.hostname.toLowerCase(),
    port: u.port || '5432',
    database,
    // Neon's pooled addresses have "-pooler" in the host. pg_dump and
    // pg_restore need a direct connection: the pooler hands each statement to
    // whichever server connection is free, which breaks both.
    pooled: /-pooler\./.test(u.hostname),
    label: `${u.hostname.toLowerCase()}/${database}`,
  };
}

const sameDatabase = (a, b) => a.host === b.host && a.port === b.port && a.database === b.database;

// The address with the password taken out, and the password on its own, so
// the password goes to pg_dump/pg_restore through the environment and never
// appears in the process list.
function splitPassword(url) {
  const u = new URL(url);
  const password = decodeURIComponent(u.password || '');
  u.password = '';
  return { bare: u.toString(), password };
}

function connect(url) {
  const local = ['localhost', '127.0.0.1', '::1'].includes(describeDatabase(url).host);
  const u = new URL(url);
  // The driver and libpq disagree on what sslmode=require means; say it
  // plainly instead: encrypted and verified everywhere except this machine.
  u.searchParams.delete('sslmode');
  u.searchParams.delete('channel_binding');
  return new pg.Client({ connectionString: u.toString(), ssl: local ? false : { rejectUnauthorized: true } });
}

function toolVersion(tool) {
  const r = spawnSync(tool, ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new BackupError(`${tool} is not installed. Install the PostgreSQL client tools (macOS: "brew install libpq", Ubuntu: "sudo apt-get install postgresql-client") and try again.`);
  }
  const m = /(\d+)(?:\.(\d+))?/.exec(r.stdout);
  return { text: r.stdout.trim(), major: Number(m?.[1] || 0) };
}

function run(tool, args, { password }) {
  return new Promise((resolve) => {
    const child = spawn(tool, args, { env: { ...process.env, PGPASSWORD: password }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { if (stderr.length < 8000) stderr += c; });
    child.on('error', (e) => resolve({ status: 1, stderr: String(e.message) }));
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;

// What pg_restore complained about, one entry per error, each marked
// harmless or not.
//
// One complaint is harmless and expected: a pg_restore newer than the
// database begins by switching off a session setting the older database
// does not have ("SET transaction_timeout = 0" from PostgreSQL 17 tools
// against a 16 database). No data or structure is involved. Everything else
// counts as a failed restore.
export function restoreErrors(stderr) {
  const entries = [];
  for (const line of String(stderr || '').split('\n')) {
    if (/^pg_restore: error: /.test(line)) entries.push(line.replace(/^pg_restore: error: /, ''));
    else if (entries.length && line.trim() && !/^pg_restore: /.test(line)) entries[entries.length - 1] += ` ${line.trim()}`;
  }
  // The count pg_restore prints when it finishes (its last such line).
  const ignored = [...String(stderr || '').matchAll(/^pg_restore: warning: errors ignored on restore: (\d+)/gm)].pop();
  return {
    errors: entries.map((message) => ({
      message,
      harmless: /unrecognized configuration parameter "[a-z_.]+"/.test(message) && /Command was: SET [a-z_.]+ = [^;]*;\s*$/.test(message),
    })),
    ignoredCount: ignored ? Number(ignored[1]) : null,
  };
}

// What is in a database, measured exactly: rows per table, the newest row
// in every table that records when rows were created, and the structure
// (indexes, constraints) a restore has to rebuild.
export async function measure(client) {
  const tables = (await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  )).rows.map((r) => r.table_name);
  const rows = {};
  for (const t of tables) {
    rows[t] = Number((await client.query(`SELECT COUNT(*)::bigint AS n FROM public.${quoteIdent(t)}`)).rows[0].n);
  }
  const stamped = (await client.query(
    `SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'created_at'
        AND data_type IN ('timestamp with time zone', 'timestamp without time zone')
      ORDER BY table_name`,
  )).rows.map((r) => r.table_name).filter((t) => tables.includes(t));
  const newest = {};
  for (const t of stamped) {
    const v = (await client.query(`SELECT MAX(created_at) AS m FROM public.${quoteIdent(t)}`)).rows[0].m;
    newest[t] = v ? new Date(v).toISOString() : null;
  }
  const structure = (await client.query(
    `SELECT
       (SELECT COUNT(*)::int FROM pg_indexes WHERE schemaname = 'public') AS indexes,
       (SELECT COUNT(*)::int FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND NOT i.indisvalid) AS broken_indexes,
       (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public') AS constraints,
       (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
         WHERE n.nspname = 'public' AND NOT c.convalidated) AS unchecked_constraints`,
  )).rows[0];
  return {
    tables: rows,
    totalRows: Object.values(rows).reduce((a, b) => a + b, 0),
    newest,
    indexes: structure.indexes,
    brokenIndexes: structure.broken_indexes,
    constraints: structure.constraints,
    uncheckedConstraints: structure.unchecked_constraints,
  };
}

// Things that must be true of any usable copy of this app's data, whatever
// the counts are. Each returns the number of rows that break the rule.
const RULES = [
  { needs: ['workspaces', 'users'], label: 'businesses whose owner account is missing',
    sql: 'SELECT COUNT(*)::int AS n FROM workspaces w WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = w.owner_id)' },
  { needs: ['clients', 'workspaces'], label: 'clients that belong to no business',
    sql: 'SELECT COUNT(*)::int AS n FROM clients c WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = c.workspace_id)' },
  { needs: ['invoices', 'workspaces'], label: 'invoices that belong to no business',
    sql: 'SELECT COUNT(*)::int AS n FROM invoices i WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = i.workspace_id)' },
  { needs: ['bookings', 'workspaces'], label: 'bookings that belong to no business',
    sql: 'SELECT COUNT(*)::int AS n FROM bookings b WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = b.workspace_id)' },
  { needs: ['users'], label: 'accounts that share an email address',
    sql: 'SELECT COUNT(*)::int AS n FROM (SELECT LOWER(email) FROM users GROUP BY 1 HAVING COUNT(*) > 1) d' },
];

async function brokenRules(client, tables) {
  const out = [];
  for (const rule of RULES) {
    if (!rule.needs.every((t) => t in tables)) continue;
    const n = (await client.query(rule.sql)).rows[0].n;
    if (n > 0) out.push(`${n} ${rule.label}`);
  }
  return out;
}

const sha256File = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

// Take a backup: one dump file plus a manifest saying exactly what is in it.
// The counts in the manifest and the dump come from the same frozen view of
// the database, so a later restore can be checked row for row even though
// the app kept writing while the dump ran.
export async function takeBackup({ sourceUrl, dir, now = new Date(), log = () => {} }) {
  const source = describeDatabase(sourceUrl);
  if (source.pooled) {
    throw new BackupError('That is a pooled address ("-pooler" in the host). A backup needs the direct one: in Neon, open Connect and switch off "Connection pooling", then copy that address.');
  }
  const tool = toolVersion('pg_dump');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const dumpPath = path.join(dir, `ivy-${stamp}.dump`);
  const manifestPath = `${dumpPath}.manifest.json`;
  if (fs.existsSync(dumpPath)) throw new BackupError(`${dumpPath} already exists. Nothing was overwritten.`);

  const client = connect(sourceUrl);
  await client.connect();
  try {
    const serverVersion = (await client.query('SHOW server_version')).rows[0].server_version;
    const serverMajor = Number(/^\d+/.exec(serverVersion)?.[0] || 0);
    if (tool.major < serverMajor) {
      throw new BackupError(`The database runs PostgreSQL ${serverMajor} and this machine's pg_dump is version ${tool.major}. pg_dump must be the same version or newer: install the PostgreSQL ${serverMajor} client tools.`);
    }
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = (await client.query('SELECT pg_export_snapshot() AS s')).rows[0].s;
    log('Counting what is in the database...');
    const measured = await measure(client);
    log(`Dumping ${measured.totalRows.toLocaleString('en-US')} rows in ${Object.keys(measured.tables).length} tables...`);
    const { bare, password } = splitPassword(sourceUrl);
    const started = Date.now();
    const r = await run('pg_dump', ['--format=custom', '--no-owner', '--no-acl', `--snapshot=${snapshot}`, `--file=${dumpPath}`, `--dbname=${bare}`], { password });
    await client.query('COMMIT');
    if (r.status !== 0) {
      fs.rmSync(dumpPath, { force: true });
      throw new BackupError(`pg_dump failed and no backup was kept: ${r.stderr.trim().split('\n').slice(-3).join(' ') || 'no message'}`);
    }
    const manifest = {
      format: 1,
      takenAt: now.toISOString(),
      source: { host: source.host, port: source.port, database: source.database },
      serverVersion,
      pgDump: tool.text,
      dump: { file: path.basename(dumpPath), bytes: fs.statSync(dumpPath).size, sha256: await sha256File(dumpPath) },
      dumpSeconds: Math.round((Date.now() - started) / 100) / 10,
      ...measured,
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return { dumpPath, manifestPath, manifest };
  } finally {
    await client.end().catch(() => {});
  }
}

function readManifest(manifestPath) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch {
    throw new BackupError(`Cannot read the manifest at ${manifestPath}. It is written next to the dump by scripts/backup-dump.mjs.`);
  }
  if (manifest.format !== 1 || !manifest.tables || !manifest.dump?.sha256) throw new BackupError('That manifest is not one this tool wrote.');
  return manifest;
}

// Differences between what the manifest says was backed up and what a
// database now holds. An empty list means an exact match.
export function compareToManifest(manifest, measured) {
  const problems = [];
  for (const [table, expected] of Object.entries(manifest.tables)) {
    if (!(table in measured.tables)) problems.push(`table ${table} is missing`);
    else if (measured.tables[table] !== expected) problems.push(`table ${table} has ${measured.tables[table]} rows, the backup had ${expected}`);
  }
  for (const table of Object.keys(measured.tables)) {
    if (!(table in manifest.tables)) problems.push(`table ${table} is not in the backup's manifest`);
  }
  for (const [table, expected] of Object.entries(manifest.newest || {})) {
    if ((measured.newest?.[table] ?? null) !== expected) problems.push(`the newest row in ${table} is from ${measured.newest?.[table] ?? 'never'}, the backup's was from ${expected ?? 'never'}`);
  }
  if (measured.indexes !== manifest.indexes) problems.push(`${measured.indexes} indexes, the backup had ${manifest.indexes}`);
  if (measured.constraints !== manifest.constraints) problems.push(`${measured.constraints} constraints, the backup had ${manifest.constraints}`);
  if (measured.brokenIndexes > 0) problems.push(`${measured.brokenIndexes} indexes did not build`);
  if (measured.uncheckedConstraints !== manifest.uncheckedConstraints) problems.push(`${measured.uncheckedConstraints} constraints were left unchecked, the backup had ${manifest.uncheckedConstraints}`);
  return problems;
}

// Restore a dump into an empty scratch database and prove the result is the
// backup: every table, every row count, the newest row in each table, every
// index and constraint, and the rules any usable copy must meet.
export async function checkRestore({ dumpPath, manifestPath = `${dumpPath}.manifest.json`, targetUrl, protect = [], log = () => {}, runImpl = run }) {
  const manifest = readManifest(manifestPath);
  const target = describeDatabase(targetUrl);
  if (target.pooled) {
    throw new BackupError('That is a pooled address ("-pooler" in the host). A restore needs the direct one: in Neon, open Connect and switch off "Connection pooling", then copy that address.');
  }
  // Never the database the backup came from, and never one the caller names
  // as live (the scripts pass the app's own DATABASE_URL).
  const guarded = [{ ...manifest.source, why: 'the database this backup was taken from' },
    ...protect.filter(Boolean).map((u) => ({ ...describeDatabase(u), why: 'the database the app is using' }))];
  const hit = guarded.find((g) => sameDatabase(g, target));
  if (hit) throw new BackupError(`Refused: ${target.label} is ${hit.why}. A restore check must go into a separate, empty database.`);

  if (!fs.existsSync(dumpPath)) throw new BackupError(`No dump file at ${dumpPath}.`);
  const bytes = fs.statSync(dumpPath).size;
  const sum = await sha256File(dumpPath);
  if (bytes !== manifest.dump.bytes || sum !== manifest.dump.sha256) {
    throw new BackupError('The dump file does not match its manifest (different size or checksum). It was changed, cut short or damaged after the backup was taken, so it was not restored.');
  }
  const tool = toolVersion('pg_restore');

  const client = connect(targetUrl);
  await client.connect();
  try {
    const existing = Number((await client.query(
      "SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
    )).rows[0].n);
    if (existing > 0) {
      throw new BackupError(`Refused: ${target.label} already has ${existing} tables. This tool only restores into an empty database and never deletes anything. Create a new empty database and use that.`);
    }
    log(`Restoring ${manifest.totalRows.toLocaleString('en-US')} rows into ${target.label}...`);
    const { bare, password } = splitPassword(targetUrl);
    const started = Date.now();
    // Not --exit-on-error: that stops at the one harmless complaint a newer
    // pg_restore makes to an older database (restoreErrors above). Every
    // complaint is read instead, and any other one fails the check.
    const r = await runImpl('pg_restore', ['--no-owner', '--no-acl', `--dbname=${bare}`, dumpPath], { password });
    const restoreSeconds = Math.round((Date.now() - started) / 100) / 10;
    const notes = [];
    if (r.status !== 0) {
      const { errors, ignoredCount } = restoreErrors(r.stderr);
      const serious = errors.filter((e) => !e.harmless);
      const unread = ignoredCount != null && ignoredCount !== errors.length;
      if (serious.length || errors.length === 0 || unread) {
        const what = serious.length
          ? `${serious.length === 1 ? 'an error' : `${serious.length} errors`}: ${serious.slice(0, 3).map((e) => e.message).join(' | ')}`
          : unread ? `${ignoredCount} errors, not all of which could be read: ${r.stderr.trim().split('\n').slice(-3).join(' ')}`
            : `an error: ${r.stderr.trim().split('\n').slice(-3).join(' ') || 'no message'}`;
        return { ok: false, manifest, restoreSeconds, target: target.label, tool: tool.text, notes, problems: [`pg_restore reported ${what}`] };
      }
      notes.push(`${tool.text} is newer than this database and tried to switch off a setting the database does not have. That is harmless and was ignored.`);
    }
    log('Checking the restored copy against the manifest...');
    const measured = await measure(client);
    const problems = [...compareToManifest(manifest, measured), ...(await brokenRules(client, measured.tables))];
    return { ok: problems.length === 0, problems, manifest, measured, restoreSeconds, target: target.label, tool: tool.text, notes };
  } finally {
    await client.end().catch(() => {});
  }
}

// Look at a database without changing it: what it holds and whether it
// meets the rules. For a copy made some other way, such as a Neon branch
// restored to a point in time.
export async function inspect({ url, manifestPath = null }) {
  const db = describeDatabase(url);
  const client = connect(url);
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const measured = await measure(client);
    const problems = await brokenRules(client, measured.tables);
    if (measured.brokenIndexes > 0) problems.push(`${measured.brokenIndexes} indexes are not usable`);
    let differences = null;
    if (manifestPath) differences = compareToManifest(readManifest(manifestPath), measured);
    await client.query('COMMIT');
    return { ok: problems.length === 0, problems, differences, measured, target: db.label };
  } finally {
    await client.end().catch(() => {});
  }
}

export function ageInWords(from, to = new Date()) {
  const minutes = Math.max(0, Math.round((to - new Date(from)) / 60000));
  if (minutes < 90) return `${minutes} minutes`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} hours`;
  return `${Math.round(minutes / 1440)} days`;
}
