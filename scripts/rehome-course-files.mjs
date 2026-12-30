// One-off: give every course lesson file a new storage address.
//
// Why. Members used to be handed the storage address of a lesson's video,
// audio, images, attachments and PDF. Those addresses never expire. Members
// now get links that stop working after some hours, but the addresses
// already handed out keep working until the files are moved. This moves
// them (api/_lib/courseFileMove.js has the details).
//
// What changes. Each file is copied inside storage to a new address and
// the lesson is pointed at the copy. Lessons look and play exactly as
// before. The old copies are removed by the nightly storage clean-up
// (the day after), and from then the old addresses lead nowhere. Running
// it twice is harmless: the second run finds nothing to do.
//
// DRY RUN BY DEFAULT. Without --apply it only reads and reports.
//
//   node scripts/rehome-course-files.mjs                   # report only
//   node scripts/rehome-course-files.mjs --workspace <id>  # one business, report only
//   node scripts/rehome-course-files.mjs --apply           # move the files
//   node scripts/rehome-course-files.mjs --verbose         # one line per lesson
//
// Needs the production environment: DATABASE_URL and BLOB_READ_WRITE_TOKEN,
// the same variables the app runs with. Run it after the release that gives
// members expiring links is live (before that, the app would hand the new
// addresses out again).
import { copy, head } from '@vercel/blob';
import { rehomeCourseFiles } from '../api/_lib/courseFileMove.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const verbose = args.includes('--verbose');
const wsAt = args.indexOf('--workspace');
const onlyWorkspace = wsAt >= 0 ? args[wsAt + 1] : null;
if (wsAt >= 0 && !/^[0-9a-f-]{36}$/i.test(String(onlyWorkspace || ''))) {
  console.error('--workspace needs a workspace id');
  process.exit(2);
}
const token = process.env.BLOB_READ_WRITE_TOKEN;
if (!process.env.DATABASE_URL || !token) {
  console.error('DATABASE_URL and BLOB_READ_WRITE_TOKEN must be set (the production values).');
  process.exit(2);
}

// The copy is made by storage itself: no file passes through this machine.
async function copyFile(fromUrl, toPathname) {
  const info = await head(fromUrl, { token });
  const made = await copy(fromUrl, toPathname, { access: 'public', token, addRandomSuffix: false, contentType: info.contentType });
  return made.url;
}

async function main() {
  console.log(apply
    ? 'APPLY: course lesson files are being moved to new storage addresses.'
    : 'DRY RUN: nothing is changed. Add --apply to move the files.');
  const t = await rehomeCourseFiles({ apply, workspaceId: onlyWorkspace, copyFile, log: verbose || apply ? (line) => console.log(line) : () => {} });
  console.log(`\nLessons read: ${t.lessons}`);
  console.log(`Lessons with files to move: ${t.lessonsToMove} (${t.files} files)`);
  console.log(`Files already moved: ${t.alreadyMoved}`);
  if (t.foreign) console.log(`Files left alone (not this business's own file in Ivy's storage): ${t.foreign}`);
  if (apply) {
    console.log(`Files copied: ${t.copied}`);
    console.log(`Lessons now on new addresses: ${t.lessonsMoved}`);
    if (t.changedMeanwhile) console.log(`Lessons edited while this ran (run again for these): ${t.changedMeanwhile}`);
    if (t.failed) console.log(`Lessons that FAILED and were left as they are: ${t.failed}`);
  }
  process.exit(apply && (t.failed || t.changedMeanwhile) ? 1 : 0);
}
main().catch((err) => { console.error(err); process.exit(1); });
