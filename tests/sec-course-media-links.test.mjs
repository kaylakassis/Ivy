// The files of a course lesson (uploaded video, audio, images, attachments,
// the lesson PDF) sit in storage at an address that never changes and
// needs no sign-in. Members and sales-page visitors used to be handed that
// address, so one look at a lesson gave a link that worked for ever: after
// a refund, after access ended, after the lesson was taken down.
//
//   [1] a member receives expiring links, never a storage address
//   [2] a sales-page visitor (preview lessons) receives the same
//   [3] the owner's editor still gets, and can still save, the stored
//       addresses of the owner's own files
//   [4] a link serves the file: whole, in parts (a player seeking), HEAD;
//       no redirect and no storage address in any header
//   [5] what is shown in the page and what is sent as a download
//   [6] refusals: expired or altered link, a lesson that was deleted, an
//       archived program, a file that is not the business's own, a link
//       made for something else
//   [7] a lesson a member cannot open yet carries no link at all
//   [8] the addresses handed out before can be retired: every file is
//       moved to a new one (dry run first, safe to run twice)
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-course-media-links.test.mjs
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_coursemedia1_0123456789abcdef';
process.env.APP_URL = 'https://www.joinivy.ai';

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { signDocFileToken } = await import('../api/_lib/docFiles.js');
const courseMedia = await import('../api/_lib/courseMedia.js').catch(() => null);
const mediaHandler = (await import('../api/programs/media.js').catch(() => null))?.default || null;
const programsIndex = (await import('../api/programs/index.js')).default;
const programById = (await import('../api/programs/[id].js')).default;
const programItems = (await import('../api/programs/[id]/items.js')).default;
const programModules = (await import('../api/programs/[id]/modules.js')).default;
const programMembers = (await import('../api/programs/[id]/members.js')).default;
const programPublic = (await import('../api/programs/public/[id].js')).default;
const meProgram = (await import('../api/me/programs/[id].js')).default;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const STORE = 'coursemedia1.public.blob.vercel-storage.com';
const BLOBS = new Map();
const asked = [];
// Stand-in for storage: real Response objects, with byte ranges.
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (!s.includes('.blob.vercel-storage.com/')) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  const headers = new Headers(init.headers || {});
  asked.push({ url: s, method: init.method || 'GET', range: headers.get('range') });
  const f = BLOBS.get(s.split('?')[0]);
  if (!f) return new Response('missing', { status: 404 });
  const buf = f.bytes;
  const base = { 'content-type': f.type, 'accept-ranges': 'bytes', 'x-storage-url': s };
  const m = /^bytes=(\d*)-(\d*)$/.exec(headers.get('range') || '');
  if (m) {
    const start = m[1] === '' ? buf.length - Number(m[2]) : Number(m[1]);
    if (start >= buf.length) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${buf.length}` } });
    const end = m[1] === '' || m[2] === '' ? buf.length - 1 : Math.min(Number(m[2]), buf.length - 1);
    const part = buf.subarray(start, end + 1);
    return new Response(init.method === 'HEAD' ? null : part, { status: 206,
      headers: { ...base, 'content-length': String(part.length), 'content-range': `bytes ${start}-${end}/${buf.length}` } });
  }
  return new Response(init.method === 'HEAD' ? null : buf, { status: 200, headers: { ...base, 'content-length': String(buf.length) } });
};

function mkRes() {
  return { statusCode: 200, headers: {}, chunks: [], body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    write(c) { this.chunks.push(Buffer.from(c)); return true; },
    end(s) { if (s !== undefined && typeof s !== 'object') { this.body = this.body ?? s; this.chunks.push(Buffer.from(String(s))); } else if (s !== undefined) this.chunks.push(Buffer.from(s)); return this; },
    on() {}, once() {}, off() {},
    bytes() { return Buffer.concat(this.chunks); } };
}
const HOST = 'www.joinivy.ai';
const T = `scm${Date.now()}`;
let ipN = 0;
function req({ method = 'GET', cookie, query = {}, body, headers = {} } = {}) {
  return { method, url: '/t', query, body,
    headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': `198.18.${20 + (ipN >> 7)}.${(ipN++ % 120) + 5}`, 'user-agent': 'test', ...(cookie ? { cookie } : {}), ...headers } };
}
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
// Follow a link the way a browser would: the token comes out of the URL.
async function open(link, { method = 'GET', range } = {}) {
  const t = new URL(link).searchParams.get('t');
  return call(mediaHandler, req({ method, query: { t }, headers: range ? { range } : {} }));
}
const cookieFor = (uid) => `ivy_session=${signSession(uid)}`;
const users = [];
async function mkOwner(label) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`${T}-${label}@example.com`}, 'x', ${`${label} Owner`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${`${T}-${label}`})
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = ${`${label} Studio`}`;
  users.push(u);
  return { uid: u, wid, cookie: cookieFor(u) };
}
async function mkClientUser(label, wid) {
  const email = `${T}-${label}@example.com`;
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const cid = (await sql`INSERT INTO clients (workspace_id, user_id, name, email, stage) VALUES (${wid}, ${u}, ${label}, ${email}, 'active') RETURNING id`).rows[0].id;
  users.push(u);
  return { uid: u, cid, cookie: cookieFor(u) };
}
function put(wid, name, type, bytes) {
  const url = `https://${STORE}/ws/${wid}/programs/${name}`;
  BLOBS.set(url, { type, bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes) });
  return url;
}
const STORAGE_RE = /blob\.vercel-storage\.com/;
const LINK_RE = /^https:\/\/www\.joinivy\.ai\/api\/programs\/media\?t=[A-Za-z0-9._%-]+$/;

async function run() {
  await ensureSchemaApplied();
  const A = await mkOwner('alpha');
  const B = await mkOwner('beta');
  const video = Buffer.alloc(300_000); for (let i = 0; i < video.length; i++) video[i] = i % 251;
  const files = {
    video: put(A.wid, `intro-${T}.mp4`, 'video/mp4', video),
    audio: put(A.wid, `talk-${T}.mp3`, 'audio/mpeg', 'ID3 audio bytes '.repeat(500)),
    pdf: put(A.wid, `guide-${T}.pdf`, 'application/pdf', '%PDF-1.7\n' + 'guide '.repeat(2000)),
    img0: put(A.wid, `one-${T}.png`, 'image/png', 'PNG one'),
    img1: put(A.wid, `two-${T}.jpg`, 'image/jpeg', 'JPG two'),
    att0: put(A.wid, `sheet-${T}.pdf`, 'application/pdf', '%PDF-1.7\nworksheet'),
    att1: put(A.wid, `notes-${T}.txt`, 'text/plain', 'plain notes'),
    // Storage says this "image" is a web page (somebody uploaded one under an image name).
    trick: put(A.wid, `trick-${T}.png`, 'text/html', '<script>alert(1)</script>'),
    theirs: put(B.wid, `private-${T}.mp4`, 'video/mp4', 'beta bytes'),
  };

  let r = await call(programsIndex, req({ method: 'POST', cookie: A.cookie, body: { title: `Course ${T}`, description: 'A course.', priceCents: 0 } }));
  const P = r.body.program;
  r = await call(programModules, req({ method: 'POST', cookie: A.cookie, query: { id: P.id }, body: { title: 'Later', unlockAfterDays: 30 } }));
  const LATER = r.body.module;
  const mk = async (body) => {
    const x = await call(programItems, req({ method: 'POST', cookie: A.cookie, query: { id: P.id }, body: { notify: false, ...body } }));
    if (x.statusCode !== 201) throw new Error(`lesson not created: ${x.statusCode} ${JSON.stringify(x.body)}`);
    return x.body.item;
  };
  const vid = await mk({ type: 'video', title: 'Intro video', mediaUrl: files.video, mediaName: 'intro.mp4', isPreview: true,
    images: [{ url: files.img0, name: 'one.png' }, { url: files.img1, name: 'two.jpg' }],
    attachments: [{ url: files.att0, name: 'Worksheet.pdf' }, { url: files.att1, name: 'notes.txt' }] });
  const aud = await mk({ type: 'audio', title: 'Talk', mediaUrl: files.audio, mediaName: 'talk.mp3' });
  const pdf = await mk({ type: 'pdf', title: 'Guide', fileUrl: files.pdf, fileName: 'Guide.pdf' });
  const yt = await mk({ type: 'video', title: 'Linked video', videoUrl: 'https://youtu.be/dQw4w9WgXcQ' });
  const trick = await mk({ type: 'post', title: 'Trick', body: 'See the picture.', images: [{ url: files.trick, name: 'trick.png' }] });
  const locked = await mk({ type: 'video', title: 'Week five', mediaUrl: files.video, mediaName: 'late.mp4', moduleId: LATER.id });
  r = await call(programById, req({ method: 'PATCH', cookie: A.cookie, query: { id: P.id }, body: { status: 'published' } }));
  assert(r.statusCode === 200, `program published (${r.statusCode})`);
  const mem = await mkClientUser('member', A.wid);
  r = await call(programMembers, req({ method: 'POST', cookie: A.cookie, query: { id: P.id }, body: { clientId: mem.cid } }));
  assert(r.statusCode === 201, 'member enrolled');

  console.log('\n[1] what a member receives');
  r = await call(meProgram, req({ cookie: mem.cookie, query: { id: P.id } }));
  assert(r.statusCode === 200, `the member opens the course (${r.statusCode})`);
  const sent = JSON.stringify(r.body);
  assert(!STORAGE_RE.test(sent), 'nothing the member receives contains a storage address');
  const mine = r.body;
  const L = (id) => (mine.lessons || []).find((x) => x.id === id) || {};
  const mVid = L(vid.id), mAud = L(aud.id), mPdf = L(pdf.id), mYt = L(yt.id);
  assert(LINK_RE.test(mVid.mediaUrl || ''), `the uploaded video is an Ivy link (${String(mVid.mediaUrl).slice(0, 60)})`);
  assert(LINK_RE.test(mAud.mediaUrl || ''), 'the audio is an Ivy link');
  assert(LINK_RE.test(mPdf.fileUrl || '') && mPdf.fileName === 'Guide.pdf', 'the lesson PDF is an Ivy link and keeps its name');
  assert((mVid.images || []).length === 2 && mVid.images.every((i) => LINK_RE.test(i.url)) && mVid.images[0].name === 'one.png', 'each image is an Ivy link and keeps its name');
  assert((mVid.attachments || []).length === 2 && mVid.attachments.every((a) => LINK_RE.test(a.url)) && mVid.attachments[1].name === 'notes.txt', 'each attachment is an Ivy link and keeps its name');
  assert(new Set([mVid.mediaUrl, ...mVid.images.map((i) => i.url), ...mVid.attachments.map((a) => a.url)]).size === 5, 'every file has its own link');
  assert(mYt.videoEmbedUrl && /youtube-nocookie/.test(mYt.videoEmbedUrl) && !mYt.mediaUrl, 'a YouTube lesson is untouched');
  assert(JSON.stringify(mine.items || []).includes('/api/programs/media?t=') && !STORAGE_RE.test(JSON.stringify(mine.items || [])), 'the list older app versions read carries the same links');

  // The app fetches the course again while a lesson is open. The player's
  // address must not change under it, or the video starts over.
  await new Promise((res) => setTimeout(res, 1100));
  const again = await call(meProgram, req({ cookie: mem.cookie, query: { id: P.id } }));
  assert((again.body.lessons || []).find((x) => x.id === vid.id)?.mediaUrl === mVid.mediaUrl, 'opening the course again a moment later gives the same link');

  console.log('\n[2] what a sales-page visitor receives');
  const pub = await call(programPublic, req({ query: { id: P.id } }));
  assert(pub.statusCode === 200 && (pub.body.previews || []).length === 1, `the sales page shows the one preview lesson (${pub.statusCode})`);
  assert(!STORAGE_RE.test(JSON.stringify(pub.body)), 'nothing a visitor receives contains a storage address');
  const pv = pub.body.previews?.[0] || {};
  assert(LINK_RE.test(pv.mediaUrl || '') && (pv.images || []).every((i) => LINK_RE.test(i.url)) && (pv.attachments || []).every((a) => LINK_RE.test(a.url)), 'the preview plays from Ivy links');

  console.log('\n[3] the owner\'s editor');
  const own = await call(programById, req({ cookie: A.cookie, query: { id: P.id } }));
  const oVid = (own.body.items || []).find((x) => x.id === vid.id) || {};
  assert(own.statusCode === 200 && oVid.mediaUrl === files.video && oVid.images?.[0]?.url === files.img0, 'the owner still gets the stored addresses of their own files');
  r = await call(programItems, req({ method: 'PATCH', cookie: A.cookie, query: { id: P.id }, body: { itemId: vid.id, title: 'Intro video (edited)', mediaUrl: oVid.mediaUrl, mediaName: oVid.mediaName, images: oVid.images, attachments: oVid.attachments, isPreview: true } }));
  assert(r.statusCode === 200 && r.body.item?.title === 'Intro video (edited)', `saving the lesson from the editor still works (${r.statusCode} ${JSON.stringify(r.body?.error || '')})`);
  r = await call(programItems, req({ method: 'PATCH', cookie: A.cookie, query: { id: P.id }, body: { itemId: vid.id, title: 'x', mediaUrl: mVid.mediaUrl } }));
  assert(r.statusCode === 400, `a member's link cannot be saved as a lesson's file (${r.statusCode})`);

  if (!mediaHandler || !courseMedia) {
    assert(false, 'GET /api/programs/media exists'); return;
  }
  const { signCourseFileToken, courseFileUrl, LINK_TTL_SECONDS } = courseMedia;

  console.log('\n[4] a link serves the file');
  asked.length = 0;
  r = await open(mVid.mediaUrl);
  assert(r.statusCode === 200 && r.bytes().equals(video), `the whole video comes through (${r.statusCode}, ${r.bytes().length} bytes)`);
  assert(r.headers['content-type'] === 'video/mp4' && /^inline; filename="intro\.mp4"$/.test(r.headers['content-disposition'] || ''), `served as video, shown in the page (${r.headers['content-type']}, ${r.headers['content-disposition']})`);
  assert(r.headers['accept-ranges'] === 'bytes' && r.headers['content-length'] === String(video.length), 'the player is told it may ask for parts');
  assert(!r.headers.location && !STORAGE_RE.test(JSON.stringify(r.headers)), 'no redirect and no storage address in any header');
  assert(r.headers['cache-control'] === 'private, no-store' && r.headers['x-content-type-options'] === 'nosniff' && r.headers['referrer-policy'] === 'no-referrer', 'not cached, not sniffed, not passed on in a referrer');
  r = await open(mVid.mediaUrl, { range: 'bytes=1000-1999' });
  assert(r.statusCode === 206 && r.headers['content-range'] === `bytes 1000-1999/${video.length}` && r.bytes().equals(video.subarray(1000, 2000)), `a part in the middle (${r.statusCode} ${r.headers['content-range']})`);
  r = await open(mVid.mediaUrl, { range: 'bytes=0-1' });
  assert(r.statusCode === 206 && r.bytes().length === 2 && r.headers['content-range'] === `bytes 0-1/${video.length}`, 'the two-byte probe iPhone players send first');
  r = await open(mVid.mediaUrl, { range: 'bytes=299000-' });
  assert(r.statusCode === 206 && r.bytes().equals(video.subarray(299000)), 'an open-ended part to the end');
  r = await open(mVid.mediaUrl, { range: `bytes=${video.length + 10}-` });
  assert(r.statusCode === 416 && r.bytes().length === 0, `a part past the end is refused the way storage refuses it (${r.statusCode})`);
  r = await open(mVid.mediaUrl, { range: 'bytes=0-1,5-9' });
  assert(r.statusCode === 200 && r.bytes().length === video.length, 'a range form that is not understood gets the whole file, never an error');
  r = await open(mVid.mediaUrl, { method: 'HEAD' });
  assert(r.statusCode === 200 && r.bytes().length === 0 && r.headers['content-length'] === String(video.length), 'HEAD answers with the size and no body');
  assert(asked.every((a) => a.url === files.video), 'storage was asked only for that one file');
  r = await call(mediaHandler, req({ method: 'POST', query: { t: new URL(mVid.mediaUrl).searchParams.get('t') } }));
  assert(r.statusCode === 405, `only reading is allowed (${r.statusCode})`);

  console.log('\n[5] shown in the page, or sent as a download');
  r = await open(mAud.mediaUrl);
  assert(r.statusCode === 200 && r.headers['content-type'] === 'audio/mpeg' && /^inline/.test(r.headers['content-disposition']), 'audio plays in the page');
  r = await open(mPdf.fileUrl);
  assert(r.statusCode === 200 && r.headers['content-type'] === 'application/pdf' && /^inline; filename="Guide\.pdf"$/.test(r.headers['content-disposition']) && r.bytes().toString().startsWith('%PDF'), 'the lesson PDF opens in the page');
  r = await open(mVid.images[1].url);
  assert(r.statusCode === 200 && r.headers['content-type'] === 'image/jpeg' && r.bytes().toString() === 'JPG two', 'the second image is the second image');
  r = await open(mVid.attachments[0].url);
  assert(r.statusCode === 200 && r.headers['content-type'] === 'application/pdf' && /^attachment; filename="Worksheet\.pdf"$/.test(r.headers['content-disposition']), 'an attachment is a download, under its own name');
  r = await open(mVid.attachments[1].url);
  assert(r.statusCode === 200 && r.headers['content-type'] === 'text/plain' && /^attachment/.test(r.headers['content-disposition']) && r.bytes().toString() === 'plain notes', 'a text attachment is a download too');
  const mTrick = L(trick.id);
  r = await open(mTrick.images[0].url);
  assert(r.statusCode === 200 && r.headers['content-type'] === 'application/octet-stream' && /^attachment/.test(r.headers['content-disposition']), `an "image" that storage says is a web page is never shown as one (${r.headers['content-type']}, ${r.headers['content-disposition']})`);

  console.log('\n[6] refusals');
  const refusedLink = async (link, what) => {
    const before = asked.length;
    const x = await open(link);
    assert(x.statusCode === 404 && x.bytes().length < 200 && asked.length === before, `${what}: not found, and storage is not asked (${x.statusCode})`);
  };
  const base = 'https://www.joinivy.ai/api/programs/media?t=';
  const good = new URL(mVid.mediaUrl).searchParams.get('t');
  await refusedLink(base + encodeURIComponent(good.slice(0, -3) + (good.endsWith('aaa') ? 'bbb' : 'aaa')), 'an altered link');
  await refusedLink(base + encodeURIComponent(expiredToken(vid.id)), 'an expired link');
  r = await open(base + encodeURIComponent(signCourseFileToken(vid.id, 'media', 60)), { range: 'bytes=0-3' });
  assert(r.statusCode === 206, 'a correctly signed link that has not run out is served');
  await refusedLink(base + encodeURIComponent(signDocFileToken(vid.id, 'source')), 'a link made for a signing document');
  await refusedLink(base + 'nonsense', 'a made-up link');
  await refusedLink(courseFileUrl(vid.id, 'img7'), 'a file the lesson does not have');
  await refusedLink(courseFileUrl(yt.id, 'media'), 'a YouTube lesson has no file of ours');
  const life = globalThis.__jwt.decode(good);
  assert(life.exp - Math.floor(Date.now() / 1000) <= 2 * LINK_TTL_SECONDS && 2 * LINK_TTL_SECONDS <= 24 * 60 * 60, `a link lasts hours, not for ever (at most ${(2 * LINK_TTL_SECONDS) / 3600} h)`);
  // A stored address that is not this business's own file is never read.
  await sql`UPDATE program_items SET media_url = ${files.theirs} WHERE id = ${aud.id}`;
  await refusedLink(mAud.mediaUrl, "a lesson pointing at another business's file");
  await sql`UPDATE program_items SET media_url = 'https://evil.example/x.mp3' WHERE id = ${aud.id}`;
  await refusedLink(mAud.mediaUrl, 'a lesson pointing at another website');
  await sql`UPDATE program_items SET media_url = ${files.audio} WHERE id = ${aud.id}`;
  // The owner takes the lesson down: links already handed out stop at once.
  r = await call(programItems, req({ method: 'DELETE', cookie: A.cookie, query: { id: P.id, itemId: pdf.id } }));
  assert(r.statusCode === 200 || r.statusCode === 204, `the owner deletes the PDF lesson (${r.statusCode})`);
  await refusedLink(mPdf.fileUrl, 'a link to a deleted lesson');
  await sql`UPDATE programs SET status = 'archived' WHERE id = ${P.id}`;
  await refusedLink(mVid.mediaUrl, 'a link into an archived program');
  await sql`UPDATE programs SET status = 'published' WHERE id = ${P.id}`;
  r = await open(mVid.mediaUrl, { range: 'bytes=0-9' });
  assert(r.statusCode === 206, 'and the same link works again once the program is back');

  console.log('\n[7] a lesson that is not open yet');
  r = await call(meProgram, req({ cookie: mem.cookie, query: { id: P.id } }));
  const lk = (r.body.lessons || []).find((x) => x.id === locked.id) || {};
  assert(lk.locked === true && !lk.mediaUrl && !JSON.stringify(lk).includes('/api/programs/media'), 'a locked lesson carries no link');

  // The way back without a deploy, should files not play on the live host.
  process.env.COURSE_FILE_LINKS = 'off';
  r = await call(meProgram, req({ cookie: mem.cookie, query: { id: P.id } }));
  assert((r.body.lessons || []).find((x) => x.id === vid.id)?.mediaUrl === files.video, 'COURSE_FILE_LINKS=off hands out the stored addresses again (the emergency switch)');
  delete process.env.COURSE_FILE_LINKS;
  r = await call(meProgram, req({ cookie: mem.cookie, query: { id: P.id } }));
  assert(LINK_RE.test((r.body.lessons || []).find((x) => x.id === vid.id)?.mediaUrl || ''), 'and without it, links again');

  console.log('\n[8] the addresses already handed out can be retired');
  const move = await import('../api/_lib/courseFileMove.js').catch(() => null);
  if (!move) { assert(false, 'api/_lib/courseFileMove.js exists'); return; }
  const copied = [];
  const copyFile = async (from, to) => {
    const f = BLOBS.get(from); if (!f) throw new Error('missing in storage');
    const made = `https://${STORE}/${to}`; BLOBS.set(made, f); copied.push({ from, to }); return made;
  };
  const before = (await sql`SELECT id, file_url, media_url, images, attachments FROM program_items WHERE workspace_id = ${A.wid} ORDER BY id`).rows;
  let t = await move.rehomeCourseFiles({ workspaceId: A.wid, copyFile });
  const same = (await sql`SELECT id, file_url, media_url, images, attachments FROM program_items WHERE workspace_id = ${A.wid} ORDER BY id`).rows;
  assert(copied.length === 0 && JSON.stringify(before) === JSON.stringify(same) && t.files > 0, `a dry run reports ${t.files} files in ${t.lessonsToMove} lessons and changes nothing`);
  // One lesson is edited by its owner while the move runs: it is left alone.
  let raced = false;
  const racingCopy = async (from, to) => {
    if (!raced && from === files.audio) { raced = true; await sql`UPDATE program_items SET media_name = 'renamed.mp3', media_url = ${files.audio + '?v=2'} WHERE id = ${aud.id}`; }
    return copyFile(from, to);
  };
  t = await move.rehomeCourseFiles({ apply: true, workspaceId: A.wid, copyFile: racingCopy });
  const after = (await sql`SELECT id, type, deleted_at, file_url, media_url, images, attachments FROM program_items WHERE workspace_id = ${A.wid}`).rows;
  const row = (id) => after.find((x) => x.id === id);
  const movedRe = new RegExp(`^https://${STORE.replace(/\./g, '\\.')}/ws/${A.wid}/course/[0-9a-f]{24}/`);
  assert(movedRe.test(row(vid.id).media_url) && row(vid.id).images.every((i) => movedRe.test(i.url)) && row(vid.id).attachments.every((a) => movedRe.test(a.url)), 'the video lesson and its images and attachments are on new addresses');
  assert(row(vid.id).images[0].name === 'one.png' && row(vid.id).attachments[1].name === 'notes.txt' && row(vid.id).media_url.endsWith(`intro-${T}.mp4`), 'names are kept');
  assert(movedRe.test(row(pdf.id).file_url) && row(pdf.id).deleted_at, 'a deleted lesson is moved too: its file is still in storage');
  assert(row(vid.id).media_url === row(locked.id).media_url && copied.filter((c) => c.from === files.video).length === 1, 'a file two lessons share is copied once and both point at the one copy');
  assert(row(aud.id).media_url === files.audio + '?v=2' && t.changedMeanwhile === 1, `the lesson edited meanwhile keeps the owner's edit and is reported (${t.changedMeanwhile})`);
  assert(t.failed === 0 && t.lessonsMoved === t.lessonsToMove - 1, `every other lesson was moved (${t.lessonsMoved} of ${t.lessonsToMove})`);
  await sql`UPDATE program_items SET media_url = ${files.audio} WHERE id = ${aud.id}`;
  const n1 = copied.length;
  t = await move.rehomeCourseFiles({ apply: true, workspaceId: A.wid, copyFile });
  assert(copied.length === n1 + 1 && t.lessonsMoved === 1, 'a second run moves only the lesson that was skipped');
  const n2 = copied.length;
  t = await move.rehomeCourseFiles({ apply: true, workspaceId: A.wid, copyFile });
  assert(copied.length === n2 && t.lessonsToMove === 0 && t.alreadyMoved > 0, `a third run finds nothing to do (${t.alreadyMoved} files already moved)`);
  // The same old address in two businesses (possible for PDFs uploaded
  // before folders existed): each gets a copy in its own folder.
  const legacy = `https://${STORE}/shared-${T}.pdf`;
  BLOBS.set(legacy, { type: 'application/pdf', bytes: Buffer.from('%PDF-1.7 shared') });
  const pa = (await sql`INSERT INTO program_items (program_id, workspace_id, type, title, file_url, file_name) VALUES (${P.id}, ${A.wid}, 'pdf', 'Shared A', ${legacy}, 's.pdf') RETURNING id`).rows[0].id;
  const progB = (await sql`INSERT INTO programs (workspace_id, title, status) VALUES (${B.wid}, 'B course', 'published') RETURNING id`).rows[0].id;
  const pb = (await sql`INSERT INTO program_items (program_id, workspace_id, type, title, file_url, file_name) VALUES (${progB}, ${B.wid}, 'pdf', 'Shared B', ${legacy}, 's.pdf') RETURNING id`).rows[0].id;
  t = await move.rehomeCourseFiles({ apply: true, copyFile });
  const fa = (await sql`SELECT file_url FROM program_items WHERE id = ${pa}`).rows[0].file_url;
  const fb = (await sql`SELECT file_url FROM program_items WHERE id = ${pb}`).rows[0].file_url;
  assert(fa.includes(`/ws/${A.wid}/course/`) && fb.includes(`/ws/${B.wid}/course/`) && t.failed === 0, 'an old address two businesses share ends up in each one\'s own folder');
  r = await open(courseFileUrl(pb, 'file'));
  assert(r.statusCode === 200 && r.bytes().toString().startsWith('%PDF'), "and the other business's lesson still opens");

  // Another business's lessons were not touched by the run for A.
  assert(move.courseFileState(files.theirs, A.wid) === 'foreign' && move.courseFileState('https://evil.example/a.mp4', A.wid) === 'foreign', "another business's file, or another website's, is never moved");
  // The link the member already holds now plays from the new address, and
  // the old address is what the nightly clean-up removes.
  asked.length = 0;
  r = await open(mVid.mediaUrl, { range: 'bytes=0-9' });
  assert(r.statusCode === 206 && r.bytes().equals(video.subarray(0, 10)) && asked.length === 1 && movedRe.test(asked[0].url), "a member's link keeps working and reads the moved file");
  r = await call(programById, req({ cookie: A.cookie, query: { id: P.id } }));
  const edited = (r.body.items || []).find((x) => x.id === vid.id) || {};
  r = await call(programItems, req({ method: 'PATCH', cookie: A.cookie, query: { id: P.id }, body: { itemId: vid.id, title: 'Intro video', mediaUrl: edited.mediaUrl, mediaName: edited.mediaName, images: edited.images, attachments: edited.attachments, isPreview: true } }));
  assert(r.statusCode === 200, `the owner can still edit and save a moved lesson (${r.statusCode} ${JSON.stringify(r.body?.error || '')})`);
}
// A correctly signed link whose time has passed.
function expiredToken(itemId) {
  const jwt = globalThis.__jwt;
  return jwt.sign({ typ: 'coursefile', i: itemId, f: 'media', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET, { algorithm: 'HS256' });
}
globalThis.__jwt = (await import('jsonwebtoken')).default;

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(async () => {
  try {
    for (const id of users) {
      await sql`DELETE FROM workspaces WHERE owner_id = ${id}`.catch(() => {});
      await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
    }
    await sql`DELETE FROM rate_limits WHERE key LIKE 'coursefile:%'`.catch(() => {});
  } catch { /* cleanup is best effort */ }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
