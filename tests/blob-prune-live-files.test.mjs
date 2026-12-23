// The weekly file cleanup never deletes a file that is still in use.
//
// api/cron/blob-prune.js deletes every stored file older than a day that it
// cannot find an address for in the database. A place it does not read is
// not a small leak: those files are deleted and cannot be brought back.
//
// That happened to messages. The job looked for `blobPathname` on message
// attachments, but they are saved as { url, type, name, durationMs }, so
// every photo, PDF and voice memo sent in Messages was deleted the Sunday
// after it was sent. Group chats, client-to-client messages, shop photos
// and saved earlier versions of a website were not read at all.
//
//   [1] a file in each place the app saves one is counted as in use, in
//       every shape it has been saved in (address only, path only, both)
//   [2] a file nothing points at is still left for the cleanup
//   [3] every table in the schema that holds files is read by the job (so
//       the next new table cannot be left out without this test failing)
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/blob-prune-live-files.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { collectReferencedPathnames } from '../api/cron/blob-prune.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const HOST = 'https://store123.public.blob.vercel-storage.com/';

async function run() {
  await ensureSchemaApplied();
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`bp-${S}@example.com`}, 'x', 'Blob Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, 'Blob Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const mkClient = (n) => sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, ${n}, ${`bp-${n}-${S}@example.com`}, 'active') RETURNING id`.then((r) => r.rows[0].id);
  const a = await mkClient('a');
  const b = await mkClient('b');
  const p = (kind, name) => `ws/${wid}/${kind}/${name}-${S}`;
  const url = (pathname) => HOST + pathname;
  // What the Messages screens save for an attachment: an address, no path.
  const att = (pathname, type = 'image/jpeg') => JSON.stringify([{ url: url(pathname), type, name: 'file', durationMs: null }]);

  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] a file in each place the app saves one is in use');
    const paths = {};

    // Business to client messages: a photo and a voice memo.
    const tid = (await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${wid}, ${a}) RETURNING id`).rows[0].id;
    paths.message = p('messages', 'photo.jpg');
    paths.voice = p('messages', 'voice.m4a');
    await sql`INSERT INTO messages (thread_id, sender, text, attachments) VALUES (${tid}, 'biz', 'photo', ${att(paths.message)}::jsonb)`;
    await sql`INSERT INTO messages (thread_id, sender, text, attachments) VALUES (${tid}, 'client', '', ${att(paths.voice, 'audio/mp4')}::jsonb)`;

    // Group chat.
    const gid = (await sql`INSERT INTO group_threads (workspace_id, name) VALUES (${wid}, 'Morning class') RETURNING id`).rows[0].id;
    paths.group = p('messages', 'group.pdf');
    await sql`INSERT INTO group_messages (thread_id, workspace_id, sender, text, attachments) VALUES (${gid}, ${wid}, 'biz', 'plan', ${att(paths.group, 'application/pdf')}::jsonb)`;

    // Client to client.
    // The pair is stored smaller id first.
    const [lo, hi] = [a, b].sort();
    const did = (await sql`INSERT INTO client_dm_threads (workspace_id, client_a_id, client_b_id) VALUES (${wid}, ${lo}, ${hi}) RETURNING id`).rows[0].id;
    paths.dm = p('messages', 'dm.jpg');
    await sql`INSERT INTO client_dm_messages (thread_id, workspace_id, sender_client_id, text, attachments) VALUES (${did}, ${wid}, ${a}, 'hi', ${att(paths.dm)}::jsonb)`;

    // Shop page photos: a list of plain addresses.
    paths.shop = p('services', 'shop.jpg');
    await sql`INSERT INTO shops (owner_workspace_id, slug, name, photos) VALUES (${wid}, ${`bp-shop-${S}`}, 'Blob Shop', ${JSON.stringify([url(paths.shop)])}::jsonb)`;

    // Client files and gallery: the current shape (address + path), an older
    // row with the address only, and one with the path only.
    paths.clientBoth = p('clients', 'both.pdf');
    paths.clientUrlOnly = p('clients', 'urlonly.pdf');
    paths.galleryPathOnly = p('clients', 'gallery.jpg');
    await sql`UPDATE clients SET
        attachments = ${JSON.stringify([{ url: url(paths.clientBoth), blobPathname: paths.clientBoth, type: 'application/pdf' }, { url: url(paths.clientUrlOnly), type: 'application/pdf' }])}::jsonb,
        gallery_photos = ${JSON.stringify([{ blobPathname: paths.galleryPathOnly }])}::jsonb
      WHERE id = ${a}`;

    // A finished visit's files, saved with the address only.
    paths.visit = p('bookings', 'after.jpg');
    await sql`INSERT INTO bookings (workspace_id, client_id, client_name, date, start_min, end_min, completion_log)
      VALUES (${wid}, ${a}, 'a', CURRENT_DATE, 600, 660, ${JSON.stringify({ '2026-01-05': { notes: 'done', attachments: [{ url: url(paths.visit), type: 'image/jpeg' }] } })}::jsonb)`;

    // A website: an image on the live site, and one that is only in a saved
    // earlier version the owner can restore.
    paths.siteLive = p('clients', 'hero.jpg');
    paths.siteOld = p('clients', 'old-hero.jpg');
    const site = (await sql`INSERT INTO websites (workspace_id, sections) VALUES (${wid}, ${JSON.stringify([{ type: 'hero', image: url(paths.siteLive) }])}::jsonb) RETURNING id`).rows[0].id;
    await sql`INSERT INTO website_versions (website_id, snapshot) VALUES (${site}, ${JSON.stringify({ sections: [{ type: 'hero', image: url(paths.siteOld) }] })}::jsonb)`;

    // A document whose file is known by its address.
    paths.doc = p('documents', 'contract.pdf');
    await sql`INSERT INTO documents (workspace_id, name, file_url) VALUES (${wid}, 'Contract', ${url(paths.doc)})`;

    // Something uploaded that nothing points at.
    const orphan = p('messages', 'never-sent.jpg');

    const refs = await collectReferencedPathnames();
    assert(refs instanceof Set, 'the job could build its list of files in use');
    const says = {
      message: 'a photo sent in Messages',
      voice: 'a voice memo from a client',
      group: 'a file in a group chat',
      dm: 'a photo one client sent another',
      shop: 'a photo on a shop page',
      clientBoth: 'a client file saved with address and path',
      clientUrlOnly: 'a client file saved with the address only',
      galleryPathOnly: 'a gallery photo saved with the path only',
      visit: "a finished visit's photo saved with the address only",
      siteLive: 'an image on the live website',
      siteOld: 'an image only in a saved earlier version of the website',
      doc: "a document known by its file's address",
    };
    for (const [k, label] of Object.entries(says)) {
      assert(!!refs && refs.has(paths[k]), `${label} is in use (never deleted)`);
    }

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] a file nothing points at is still cleaned up');
    assert(!!refs && !refs.has(orphan), 'an upload that was never attached to anything is not counted as in use');
    await sql`DELETE FROM messages WHERE thread_id = ${tid} AND sender = 'biz'`;
    const after = await collectReferencedPathnames();
    assert(!!after && !after.has(paths.message) && after.has(paths.voice), 'once a message is deleted its file is left for the cleanup; the others stay');
  } finally {
    await sql`DELETE FROM shops WHERE owner_workspace_id = ${wid}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[3] every table that holds files is read by the job');
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const schema = fs.readFileSync(path.join(root, 'api/_lib/schema.js'), 'utf8');
  const job = fs.readFileSync(path.join(root, 'api/cron/blob-prune.js'), 'utf8');
  // A column holds files when it is named like one. New kinds of file
  // column should be added to this pattern.
  const FILE_COLUMN = /^(attachments|photos|images|gallery_photos|completion_log|snapshot|seo_og_image|favicon_url|[a-z_]*(photo|logo|avatar|cover|file|media|pdf)_url|[a-z_]*blob_pathname)$/;
  // Columns that match the pattern but never hold a file of ours, each with
  // the reason. Anything added here is a decision, not a shortcut.
  const NOT_FILES = {
    // A copy of the business's own photo address for the Discover list; the
    // original (services.photo_url / calendar_settings.brand_logo_url) is read.
    'discover_snapshots.cover_photo_url': 'copy of an address that is read at its source',
  };
  const found = new Set();
  let table = null;
  for (const raw of schema.split('\n')) {
    const line = raw.trim();
    let m;
    if ((m = line.match(/^CREATE TABLE IF NOT EXISTS ([a-z_]+) \(/))) { table = m[1]; continue; }
    if (line.startsWith(');')) { table = null; continue; }
    if ((m = line.match(/ALTER TABLE ([a-z_]+)\s+ADD COLUMN(?: IF NOT EXISTS)?\s+([a-z_]+)\s+(?:TEXT|JSONB)/))) {
      if (FILE_COLUMN.test(m[2])) found.add(`${m[1]}.${m[2]}`);
      continue;
    }
    if (table && (m = line.match(/^([a-z_]+)\s+(?:TEXT|JSONB)\b/)) && FILE_COLUMN.test(m[1])) found.add(`${table}.${m[1]}`);
  }
  assert(found.size >= 20, `the schema was read: ${found.size} columns that hold files`);
  for (const must of ['messages.attachments', 'group_messages.attachments', 'client_dm_messages.attachments', 'shops.photos', 'clients.attachments', 'website_versions.snapshot']) {
    assert(found.has(must), `the scan recognises ${must} as a place files are saved`);
  }
  // The job reads a table when it selects from it by name, and reads a
  // column when the column is named in that statement.
  const statements = job.split('drainSource(').slice(1);
  const reads = (tbl, col) => statements.some((st) => new RegExp(`FROM ${tbl}\\b`).test(st) && new RegExp(`\\b${col}\\b`).test(st.split('));')[0]));
  const missing = [...found].filter((k) => !(k in NOT_FILES)).filter((k) => { const [t, c] = k.split('.'); return !reads(t, c); });
  assert(missing.length === 0, `no table that holds files is left out of the cleanup's list${missing.length ? ` (MISSING: ${missing.join(', ')})` : ''}`);
  for (const k of Object.keys(NOT_FILES)) assert(found.has(k), `${k} is still a real column (its exemption is not stale)`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
