#!/usr/bin/env node
// Take a backup of the database: one dump file and a manifest that records
// exactly what is in it. Reads the database, changes nothing.
//
//   BACKUP_SOURCE_URL='postgresql://...'  node scripts/backup-dump.mjs [--out backups]
//
// BACKUP_SOURCE_URL is the DIRECT connection address (in Neon: Connect, with
// "Connection pooling" switched off). It is read from the environment so the
// password is not left in your shell history; see docs/backup-and-restore.md.
//
// The dump holds every customer's data. Keep it encrypted and out of the
// repository (backups/ is ignored by git).
import { takeBackup, BackupError } from './_lib/backup.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };

if (args.includes('--help') || args.includes('-h')) {
  console.log("Usage: BACKUP_SOURCE_URL='postgresql://...' node scripts/backup-dump.mjs [--out backups]");
  process.exit(0);
}
const sourceUrl = process.env.BACKUP_SOURCE_URL;
if (!sourceUrl) {
  console.error('Set BACKUP_SOURCE_URL to the direct connection address of the database to back up. See docs/backup-and-restore.md.');
  process.exit(2);
}

try {
  const { dumpPath, manifestPath, manifest } = await takeBackup({ sourceUrl, dir: flag('--out', 'backups'), log: (m) => console.log(m) });
  console.log('');
  console.log(`Backup taken from ${manifest.source.host}/${manifest.source.database} at ${manifest.takenAt}`);
  console.log(`  ${manifest.totalRows.toLocaleString('en-US')} rows in ${Object.keys(manifest.tables).length} tables, ${(manifest.dump.bytes / 1e6).toFixed(1)} MB, ${manifest.dumpSeconds} s`);
  console.log(`  Dump:     ${dumpPath}`);
  console.log(`  Manifest: ${manifestPath}`);
  console.log('');
  console.log('A backup is only known to be good once it has been restored. Next:');
  console.log(`  RESTORE_TARGET_URL='postgresql://...empty scratch database...' node scripts/restore-check.mjs --dump ${dumpPath}`);
} catch (e) {
  if (e instanceof BackupError) { console.error(`\n${e.message}`); process.exit(1); }
  console.error(`\nThe backup did not finish: ${e?.message || e}`);
  process.exit(1);
}
