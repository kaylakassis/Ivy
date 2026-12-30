// Attachments and client photos are only accepted from the app's own
// file storage.
//
// A message attachment, a client photo, a client file and a gallery photo
// all arrive as a link (the file itself was uploaded straight to storage).
// Any https link used to be kept. Opening the chat then loaded the other
// server (telling it who opened the chat and when), and an attachment
// called "invoice.pdf" could point anywhere.
//
//   [1] the rule: ownStorageUrl
//   [2] a client's message to a business
//   [3] the business's message to a client
//   [4] group chat (owner and member)
//   [5] the client record: photo, files, gallery; what is already stored
//       stays and can be saved again
//   [6] a message stored before this rule still loads
//
// Run: node --import ./tests/bootstrap.mjs ./tests/message-attachment-storage.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { ownStorageUrl } from '../api/_lib/ownStorage.js';
import meThread from '../api/me/threads/[id].js';
import ownerThread from '../api/messages/[id].js';
import ownerGroupMsgs from '../api/messages/groups/[id]/messages.js';
import meGroupMsgs from '../api/me/groups/[id]/messages.js';
import clientOne from '../api/clients/[id].js';
import clientsIndex from '../api/clients/index.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const req = ({ method = 'GET', cookie, query = {}, body } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

const OURS = 'https://abc123.public.blob.vercel-storage.com/ws/11111111-1111-1111-1111-111111111111/messages/photo-1.jpg';
const OURS_OLD_APP = 'https://abc123.public.blob.vercel-storage.com/messages/voice-1.webm';
const THEIRS = 'https://files.attacker.example/invoice.pdf';

async function run() {
  await ensureSchemaApplied();

  console.log('\n[1] the rule');
  assert(ownStorageUrl(OURS) === OURS, 'a file under a business folder in our storage is accepted');
  assert(ownStorageUrl(OURS_OLD_APP) === OURS_OLD_APP, 'a file an older app build uploaded (no folder) is accepted');
  assert(ownStorageUrl(THEIRS) === null, 'a link to another server is refused');
  assert(ownStorageUrl('http://abc123.public.blob.vercel-storage.com/x.jpg') === null, 'plain http is refused');
  assert(ownStorageUrl('https://abc123.public.blob.vercel-storage.com.attacker.example/x.jpg') === null, 'a lookalike host is refused');
  assert(ownStorageUrl('https://user:pw@abc123.public.blob.vercel-storage.com/x.jpg') === null && ownStorageUrl('https://abc123.public.blob.vercel-storage.com:8443/x.jpg') === null, 'a name and password or a port in the link is refused');
  assert(ownStorageUrl('javascript:alert(1)') === null && ownStorageUrl('') === null && ownStorageUrl(null) === null && ownStorageUrl('not a link') === null, 'things that are not links are refused');

  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`mas-owner-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Storage Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  const person = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`mas-client-${S}@example.com`}, 'x', 'Cleo Client', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id)
    VALUES (${wid}, 'Cleo Client', ${`mas-client-${S}@example.com`}, 'active', ${person}) RETURNING id`).rows[0].id;
  const tid = (await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${wid}, ${cid}) RETURNING id`).rows[0].id;
  const ownerCookie = `ivy_session=${signSession(owner)}`;
  const clientCookie = `ivy_session=${signSession(person)}`;
  const att = (url, name = 'invoice.pdf', type = 'application/pdf') => ({ url, name, type });

  console.log('\n[2] a client writes to the business');
  let r = await call(meThread, req({ method: 'POST', cookie: clientCookie, query: { id: tid }, body: { text: '', attachments: [att(THEIRS)] } }));
  assert(r.statusCode === 400, `an attachment on another server alone is not a message (got ${r.statusCode})`);
  r = await call(meThread, req({ method: 'POST', cookie: clientCookie, query: { id: tid }, body: { text: 'see attached', attachments: [att(THEIRS), att(OURS, 'photo.jpg', 'image/jpeg')] } }));
  assert(r.statusCode === 201, `text with a mix of attachments is sent (got ${r.statusCode})`);
  assert(r.body?.message?.attachments?.length === 1 && r.body.message.attachments[0].url === OURS, 'only the file in our storage is kept');
  r = await call(meThread, req({ method: 'POST', cookie: clientCookie, query: { id: tid }, body: { text: '', attachments: [att(OURS_OLD_APP, 'Voice message', 'audio/webm')] } }));
  assert(r.statusCode === 201 && r.body?.message?.attachments?.[0]?.url === OURS_OLD_APP, 'a voice message uploaded by an older app build still sends');
  let stored = (await sql`SELECT attachments FROM messages WHERE thread_id = ${tid}`).rows.flatMap((x) => x.attachments || []);
  assert(stored.every((a) => !a.url.includes('attacker.example')), 'nothing pointing at another server was stored');

  console.log('\n[3] the business writes to the client');
  r = await call(ownerThread, req({ method: 'POST', cookie: ownerCookie, query: { id: tid }, body: { text: '', attachments: [att(THEIRS)] } }));
  assert(r.statusCode === 400, `an attachment on another server alone is not a message (got ${r.statusCode})`);
  r = await call(ownerThread, req({ method: 'POST', cookie: ownerCookie, query: { id: tid }, body: { text: 'your invoice', attachments: [att(THEIRS), att(OURS)] } }));
  assert(r.statusCode === 201 && r.body?.message?.attachments?.length === 1 && r.body.message.attachments[0].url === OURS, 'only the file in our storage is kept');

  console.log('\n[4] group chat');
  const gid = (await sql`INSERT INTO group_threads (workspace_id, name, mode) VALUES (${wid}, 'Storage group', 'open') RETURNING id`).rows[0].id;
  await sql`INSERT INTO group_thread_members (thread_id, client_id, workspace_id) VALUES (${gid}, ${cid}, ${wid})`;
  r = await call(ownerGroupMsgs, req({ method: 'POST', cookie: ownerCookie, query: { id: gid }, body: { text: 'hello all', attachments: [att(THEIRS), att(OURS)] } }));
  assert(r.statusCode < 300 && r.body?.message?.attachments?.length === 1 && r.body.message.attachments[0].url === OURS, `the owner's group message keeps only our file (got ${r.statusCode})`);
  r = await call(meGroupMsgs, req({ method: 'POST', cookie: clientCookie, query: { id: gid }, body: { text: 'hi', attachments: [att(THEIRS)] } }));
  assert(r.statusCode < 300 && (r.body?.message?.attachments || []).length === 0, `a member's group message drops the outside link (got ${r.statusCode})`);
  stored = (await sql`SELECT attachments FROM group_messages WHERE thread_id = ${gid}`).rows.flatMap((x) => x.attachments || []);
  assert(stored.length === 1 && stored[0].url === OURS, 'only our file is stored in the group');

  console.log('\n[5] the client record');
  r = await call(clientOne, req({ method: 'PATCH', cookie: ownerCookie, query: { id: cid }, body: { photoUrl: 'https://track.attacker.example/pixel.png' } }));
  assert(r.statusCode === 400, `a photo on another server is refused (got ${r.statusCode})`);
  assert((await sql`SELECT photo_url FROM clients WHERE id = ${cid}`).rows[0].photo_url === null, 'and not stored');
  r = await call(clientOne, req({ method: 'PATCH', cookie: ownerCookie, query: { id: cid }, body: { photoUrl: OURS } }));
  assert(r.statusCode === 200 && r.body?.client?.photoUrl === OURS, 'an uploaded photo is saved');
  r = await call(clientOne, req({ method: 'PATCH', cookie: ownerCookie, query: { id: cid }, body: { photoUrl: '' } }));
  assert(r.statusCode === 200 && !r.body?.client?.photoUrl, 'the photo can be removed');
  r = await call(clientsIndex, req({ method: 'POST', cookie: ownerCookie, body: { name: 'New Person', email: `mas-new-${S}@example.com`, photoUrl: 'https://track.attacker.example/p.png', sendInvite: false } }));
  assert(r.statusCode === 400, `a new client with a photo on another server is refused (got ${r.statusCode})`);

  // What was stored before the rule (any https link was taken) stays.
  const OLD_PHOTO = 'https://old.example.org/me.jpg';
  const oldFile = { url: 'https://old.example.org/form.pdf', type: 'application/pdf', name: 'form.pdf', uploadedAt: '2025-01-01T00:00:00.000Z', blobPathname: null };
  const oldPic = { id: 'old-1', url: 'https://old.example.org/before.jpg', blobPathname: null, caption: 'before', takenAt: null, uploadedAt: '2025-01-01T00:00:00.000Z' };
  await sql`UPDATE clients SET photo_url = ${OLD_PHOTO}, attachments = ${JSON.stringify([oldFile])}::jsonb, gallery_photos = ${JSON.stringify([oldPic])}::jsonb WHERE id = ${cid}`;
  r = await call(clientOne, req({ method: 'GET', cookie: ownerCookie, query: { id: cid } }));
  assert(r.statusCode === 200 && r.body?.client?.photoUrl === OLD_PHOTO && r.body.client.attachments?.length === 1 && r.body.client.galleryPhotos?.length === 1, 'an older record with outside links still loads');
  r = await call(clientOne, req({ method: 'PATCH', cookie: ownerCookie, query: { id: cid }, body: {
    photoUrl: OLD_PHOTO,
    attachments: [oldFile, { url: THEIRS, type: 'application/pdf', name: 'invoice.pdf' }, { url: OURS, type: 'image/jpeg', name: 'new.jpg' }],
    galleryPhotos: [{ ...oldPic, caption: 'before (edited)' }, { id: 'bad', url: 'https://track.attacker.example/g.jpg' }, { id: 'good', url: OURS }],
  } }));
  assert(r.statusCode === 200, `saving an older record again works (got ${r.statusCode})`);
  const files = (r.body?.client?.attachments || []).map((a) => a.url);
  const pics = (r.body?.client?.galleryPhotos || []).map((p) => p.url);
  assert(r.body?.client?.photoUrl === OLD_PHOTO, 'the photo it already had is kept');
  assert(files.length === 2 && files.includes(oldFile.url) && files.includes(OURS) && !files.includes(THEIRS), 'files: the old one and the uploaded one are kept, the outside link is dropped');
  assert(pics.length === 2 && pics.includes(oldPic.url) && pics.includes(OURS), 'gallery: the old one and the uploaded one are kept, the outside link is dropped');
  assert(r.body.client.galleryPhotos.find((p) => p.id === 'old-1')?.caption === 'before (edited)', 'an older gallery photo can still be edited');

  console.log('\n[6] a message stored before this rule still loads');
  await sql`INSERT INTO messages (thread_id, sender, text, attachments) VALUES (${tid}, 'biz', 'old one', ${JSON.stringify([att('https://old.example.org/a.pdf')])}::jsonb)`;
  r = await call(meThread, req({ method: 'GET', cookie: clientCookie, query: { id: tid } }));
  assert(r.statusCode === 200 && r.body?.messages?.some((m) => m.attachments?.[0]?.url === 'https://old.example.org/a.pdf'), 'the client still sees the older message and its attachment');
  r = await call(ownerThread, req({ method: 'GET', cookie: ownerCookie, query: { id: tid } }));
  assert(r.statusCode === 200 && r.body?.messages?.some((m) => m.attachments?.[0]?.url === 'https://old.example.org/a.pdf'), 'and so does the owner');
}

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(() => {
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
