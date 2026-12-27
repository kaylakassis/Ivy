#!/usr/bin/env node
// Prove a backup can be restored. Two ways to use it:
//
// 1. Restore a dump into an EMPTY scratch database and check the result
//    against the dump's manifest, table by table and row for row:
//
//      RESTORE_TARGET_URL='postgresql://...'  node scripts/restore-check.mjs --dump backups/ivy-....dump
//
// 2. Look at a copy made some other way (a Neon branch restored to a point
//    in time) without changing it. Prints what it holds and how recent its
//    newest rows are, so you can confirm it is the moment you wanted:
//
//      RESTORE_TARGET_URL='postgresql://...'  node scripts/restore-check.mjs --inspect [--manifest file]
//
// It never deletes anything. It refuses a target that already has tables,
// the database the backup came from, and the database in DATABASE_URL.
// The procedure is docs/backup-and-restore.md.
import { checkRestore, inspect, ageInWords, BackupError } from './_lib/backup.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : null; };

if (args.includes('--help') || args.includes('-h') || (!flag('--dump') && !args.includes('--inspect'))) {
  console.log("Usage: RESTORE_TARGET_URL='postgresql://...' node scripts/restore-check.mjs --dump <file> [--manifest <file>]");
  console.log("       RESTORE_TARGET_URL='postgresql://...' node scripts/restore-check.mjs --inspect [--manifest <file>]");
  process.exit(args.includes('--help') || args.includes('-h') ? 0 : 2);
}
const targetUrl = process.env.RESTORE_TARGET_URL;
if (!targetUrl) {
  console.error('Set RESTORE_TARGET_URL to the direct connection address of the scratch database. See docs/backup-and-restore.md.');
  process.exit(2);
}

const newestLines = (newest) => Object.entries(newest || {})
  .filter(([, v]) => v).sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, 6)
  .map(([t, v]) => `    ${t.padEnd(28)} ${v}  (${ageInWords(v)} ago)`);

try {
  if (args.includes('--inspect')) {
    const r = await inspect({ url: targetUrl, manifestPath: flag('--manifest') });
    console.log(`\n${r.target}: ${r.measured.totalRows.toLocaleString('en-US')} rows in ${Object.keys(r.measured.tables).length} tables, ${r.measured.indexes} indexes`);
    console.log('  Most recent rows (this is the moment the copy is from):');
    console.log(newestLines(r.measured.newest).join('\n') || '    no dated rows');
    if (r.differences) {
      console.log(r.differences.length ? `  Differs from the manifest in ${r.differences.length} ways:` : '  Matches the manifest exactly.');
      for (const d of r.differences.slice(0, 40)) console.log(`    - ${d}`);
    }
    for (const p of r.problems) console.log(`  PROBLEM: ${p}`);
    console.log(r.ok ? '\nPASS: the copy is intact.' : '\nFAIL: the copy has problems. Do not switch the app to it.');
    process.exit(r.ok ? 0 : 1);
  }

  const r = await checkRestore({
    dumpPath: flag('--dump'),
    ...(flag('--manifest') ? { manifestPath: flag('--manifest') } : {}),
    targetUrl,
    protect: [process.env.DATABASE_URL, process.env.BACKUP_SOURCE_URL],
    log: (m) => console.log(m),
  });
  console.log('');
  console.log(`Backup of ${r.manifest.source.host}/${r.manifest.source.database} taken ${r.manifest.takenAt} (${ageInWords(r.manifest.takenAt)} ago)`);
  console.log(`Restored into ${r.target} in ${r.restoreSeconds} s`);
  for (const n of r.notes || []) console.log(`  Note: ${n}`);
  if (r.ok) {
    console.log(`  ${Object.keys(r.measured.tables).length} tables, ${r.measured.totalRows.toLocaleString('en-US')} rows: every count matches the backup`);
    console.log(`  ${r.measured.indexes} indexes and ${r.measured.constraints} constraints rebuilt`);
    console.log('  Most recent rows:');
    console.log(newestLines(r.measured.newest).join('\n') || '    no dated rows');
    console.log('\nPASS: this backup restores to an exact, intact copy.');
    console.log('Write the date and the restore time in the log in docs/backup-and-restore.md, then delete the scratch database.');
    process.exit(0);
  }
  console.log(`  ${r.problems.length} problems:`);
  for (const p of r.problems.slice(0, 60)) console.log(`    - ${p}`);
  console.log('\nFAIL: this backup did not restore to a matching copy. Treat it as unusable and take a new one.');
  process.exit(1);
} catch (e) {
  if (e instanceof BackupError) { console.error(`\n${e.message}`); process.exit(1); }
  console.error(`\nThe restore check did not finish: ${e?.message || e}`);
  process.exit(1);
}
