// Admin > Readiness > One-time jobs: the two clean-up jobs that used to be
// scripts for the operator's own machine, run on the server a piece at a
// time (api/admin/one-off-jobs.js, api/_lib/opsJobs.js).
//
// They moved because the production keys cannot be read out of the hosting
// settings, so a script on a laptop cannot be given them.
//
//   [1] operators only
//   [2] saved cards: Check changes nothing, Apply changes what needs it
//   [3] a run in many small pieces ends exactly where one big piece does
//   [4] lesson files: Check changes nothing, Apply moves them, in pieces too
//   [5] a run that cannot work says so before it starts
//   [6] the scripts and the buttons are the same code
//
// Run: node --import ./tests/bootstrap.mjs ./tests/admin-one-off-jobs.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const STORE_ID = 'oneoffjobs1';
process.env.SUPER_ADMIN_EMAIL = `oneoff-ops-${S}@example.com`;
process.env.STRIPE_SECRET_KEY = 'sk_live_oneoffjobs';
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.BLOB_READ_WRITE_TOKEN = `vercel_blob_rw_${STORE_ID}_0123456789abcdef`;
delete process.env.COURSE_FILE_LINKS;

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { encrypt } = await import('../api/_lib/secrets.js');
const { hideSavedCardsForWorkspace } = await import('../api/_lib/savedCards.js');
const ops = await import('../api/_lib/opsJobs.js');
const handler = (await import('../api/admin/one-off-jobs.js')).default;

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };

// ── Stripe stand-in: a small card store ──────────────────────────────
const cards = new Map(); // pm id -> { customer, allow_redisplay }
let cardUpdates = 0;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); const method = (init.method || 'GET').toUpperCase();
  if (!/api\.stripe\.com/.test(u)) return json({ id: 'x' });
  let m;
  if ((m = u.match(/\/v1\/customers\/([^/?]+)\/payment_methods/))) {
    const q = new URL(u).searchParams;
    const all = [...cards.keys()].filter((id) => cards.get(id).customer === m[1]);
    const size = Math.min(Number(q.get('limit')) || 10, 100);
    const from = q.get('starting_after') ? all.indexOf(q.get('starting_after')) + 1 : 0;
    return json({ data: all.slice(from, from + size).map((id) => ({ id, object: 'payment_method', type: 'card', customer: m[1], allow_redisplay: cards.get(id).allow_redisplay, card: { brand: 'visa', last4: '4242' } })), has_more: from + size < all.length });
  }
  if ((m = u.match(/\/v1\/payment_methods\/([^/?]+)$/))) {
    if (!cards.has(m[1])) return json({ error: { message: 'No such payment_method' } }, 404);
    if (method === 'POST') {
      const body = Object.fromEntries(new URLSearchParams(String(init.body || '')));
      if (body.allow_redisplay) { cards.get(m[1]).allow_redisplay = body.allow_redisplay; cardUpdates += 1; }
    }
    return json({ id: m[1], object: 'payment_method', customer: cards.get(m[1]).customer, allow_redisplay: cards.get(m[1]).allow_redisplay });
  }
  return json({});
};

// ── Storage stand-in ─────────────────────────────────────────────────
const copied = [];
ops.storage.copier = (token) => async (fromUrl, toPathname) => {
  if (!token) throw new Error('no storage token');
  copied.push({ from: fromUrl, to: toPathname });
  return `https://${STORE_ID}.public.blob.vercel-storage.com/${toPathname}`;
};

// ── helpers ──────────────────────────────────────────────────────────
function mkRes() { return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end() { return this; } }; }
async function call(body, { cookie, method = 'POST', origin = 'http://localhost:3000' } = {}) {
  const req = { method, url: '/api/admin/one-off-jobs', query: {}, body, headers: { host: 'localhost:3000', origin, 'content-type': 'application/json', 'x-real-ip': '198.18.77.7', ...(cookie ? { cookie } : {}) } };
  const res = mkRes(); res.req = req; await handler(req, res); return res;
}
// Presses a button the way the Admin page does: piece after piece until done.
async function runJob(job, apply, cookie, { pieceMs } = {}) {
  let state; let pieces = 0; const notes = [];
  for (;;) {
    const r = await call({ job, apply, ...(state ? { state } : {}), ...(pieceMs !== undefined ? { pieceMs } : {}) }, { cookie });
    pieces += 1;
    if (r.statusCode !== 200) return { failed: r, pieces };
    notes.push(...r.body.notes);
    if (r.body.done) return { ...r.body, pieces, notes };
    state = r.body.state;
    if (pieces > 20000) throw new Error('the run never finished');
  }
}
const cleanupUsers = [];
async function mkUser(label, { admin = false } = {}) {
  const email = admin ? process.env.SUPER_ADMIN_EMAIL : `oneoff-${label}-${S}@example.com`;
  const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type) VALUES (${email}, 'x', ${label}, NOW(), ${admin ? 'super_admin' : 'regular'}) RETURNING id`).rows[0].id;
  cleanupUsers.push(id);
  return { id, cookie: `ivy_session=${signSession(id)}` };
}
async function mkBiz(label, { ownTestKey = false } = {}) {
  const u = await mkUser(label);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at) VALUES (${u.id}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  if (ownTestKey) await sql`INSERT INTO finance_settings (workspace_id, stripe_secret_encrypted, currency) VALUES (${wid}, ${encrypt('sk_test_oneoff_own')}, 'USD')`;
  else await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency) VALUES (${wid}, ${`acct_oneoff_${label}_${S}`}, 'complete', 'USD')`;
  return { ...u, wid };
}
let clientN = 0;
async function mkClientWithCards(wid, allow) {
  const customer = `cus_oneoff_${S}_${String(++clientN).padStart(3, '0')}`;
  await sql`INSERT INTO clients (workspace_id, name, email, stage, stripe_customer_id) VALUES (${wid}, ${`Client ${clientN}`}, ${`oneoff-c${clientN}-${S}@example.com`}, 'active', ${customer})`;
  allow.forEach((a, i) => cards.set(`pm_oneoff_${S}_${clientN}_${i}`, { customer, allow_redisplay: a }));
  return customer;
}
const myCards = () => [...cards.entries()].filter(([id]) => id.startsWith(`pm_oneoff_${S}_`));
const fileUrl = (wid, name) => `https://${STORE_ID}.public.blob.vercel-storage.com/ws/${wid}/${name}`;
const MOVED = (wid) => new RegExp(`/ws/${wid}/course/[0-9a-f]{24}/`);
const lessons = (wid) => sql`SELECT id, file_url, media_url, images, attachments FROM program_items WHERE workspace_id = ${wid} ORDER BY title`.then((r) => r.rows);
const audits = (actorId, action) => sql`SELECT meta FROM audit_events WHERE actor_user_id = ${actorId} AND action = ${action} ORDER BY created_at`.then((r) => r.rows.map((x) => x.meta));

async function main() {
  await ensureSchemaApplied();
  const admin = await mkUser('ops', { admin: true });
  const A = await mkBiz('alpha');
  const B = await mkBiz('beta');
  const T = await mkBiz('testkey', { ownTestKey: true });
  // Alpha: five customers, six cards payment pages would offer, one already off.
  await mkClientWithCards(A.wid, ['always']);
  await mkClientWithCards(A.wid, ['always', 'always']);
  await mkClientWithCards(A.wid, ['limited']);
  await mkClientWithCards(A.wid, ['always']);
  await mkClientWithCards(A.wid, ['always', 'always']);
  // Beta: two customers, one card to change.
  await mkClientWithCards(B.wid, ['always']);
  await mkClientWithCards(B.wid, []);
  await mkClientWithCards(T.wid, ['always']);
  await sql`DELETE FROM rate_limits WHERE key LIKE 'admin:one-off-jobs:%'`;

  console.log('\n[1] operators only');
  let r = await call({ job: 'saved_cards', apply: false });
  assert(r.statusCode === 401, `nobody signed in: refused (${r.statusCode})`);
  r = await call({ job: 'saved_cards', apply: true }, { cookie: A.cookie });
  assert(r.statusCode === 403 && cardUpdates === 0, `a business owner: refused, and nothing was touched (${r.statusCode})`);
  r = await call({ job: 'saved_cards', apply: false }, { cookie: admin.cookie, origin: 'https://evil.example' });
  assert(r.statusCode === 403, `the operator's session used from another site: refused (${r.statusCode})`);
  r = await call({ job: 'saved_cards', apply: false }, { cookie: admin.cookie, method: 'GET' });
  assert(r.statusCode === 405, 'only POST');
  r = await call({ job: 'drop_everything', apply: true }, { cookie: admin.cookie });
  const r2 = await call({ job: 'constructor', apply: true }, { cookie: admin.cookie });
  assert(r.statusCode === 400 && r2.statusCode === 400, 'a job that is not on the list is refused');
  r = await call({ job: 'saved_cards' }, { cookie: admin.cookie });
  const r3 = await call({ job: 'saved_cards', apply: 'yes' }, { cookie: admin.cookie });
  assert(r.statusCode === 400 && r3.statusCode === 400 && cardUpdates === 0, 'a request that does not say plainly whether to apply is refused, not guessed');
  r = await call({ job: 'saved_cards', apply: false, state: { cursor: { workspaceId: "x'; DROP TABLE clients; --" }, totals: {} } }, { cookie: admin.cookie });
  assert(r.statusCode === 400, 'a made-up place to carry on from is refused');

  console.log('\n[2] saved cards');
  const before = JSON.stringify(myCards());
  const check = await runJob('saved_cards', false, admin.cookie);
  assert(check.done && !check.failed && Array.isArray(check.summary) && check.summary.some((l) => /^Would change to "limited": \d+/.test(l)), 'Check finishes with the closing lines');
  assert(JSON.stringify(myCards()) === before && cardUpdates === 0, 'and changes nothing');
  assert(check.totals.toHide >= 7 && check.totals.customers >= 7 && check.totals.businesses >= 2, `it counts the cards that need changing (${check.totals.toHide} across ${check.totals.businesses} businesses)`);
  assert(check.clean === false && check.summary.some((l) => /^NOT A CLEAN RUN/.test(l)), 'a business on a test key is said not to have been looked at, and the run is not called clean');
  const applied = await runJob('saved_cards', true, admin.cookie, { pieceMs: 0 });
  const mine = myCards();
  const inBiz = (wid) => sql`SELECT stripe_customer_id FROM clients WHERE workspace_id = ${wid}`.then((x) => new Set(x.rows.map((c) => c.stripe_customer_id)));
  const aCust = await inBiz(A.wid); const bCust = await inBiz(B.wid); const tCust = await inBiz(T.wid);
  assert(applied.done && mine.filter(([, c]) => aCust.has(c.customer) || bCust.has(c.customer)).every(([, c]) => c.allow_redisplay === 'limited'), 'Apply turns every card of the businesses it can reach to "limited"');
  assert(cardUpdates === 7 && applied.totals.hidden >= 7, `only the cards that needed it were changed (${cardUpdates} updates)`);
  assert(mine.filter(([, c]) => tCust.has(c.customer)).every(([, c]) => c.allow_redisplay === 'always') && applied.notes.some((n) => n.includes(T.wid) && /NOT LOOKED AT, a test Stripe key is loaded/.test(n)),
    'the business on a test key was left alone, and named');
  assert(applied.notes.some((n) => n.includes(A.wid) && /7 cards on 5 customers, 6 to change, 6 changed/.test(n)), 'a business done in several pieces is reported once, as a whole');
  const second = await runJob('saved_cards', true, admin.cookie);
  assert(second.done && cardUpdates === 7 && !second.notes.some((n) => n.includes(A.wid) || n.includes(B.wid)), 'a second Apply finds nothing to do');
  const started = await audits(admin.id, 'admin.one_off_job.start'); const finished = await audits(admin.id, 'admin.one_off_job.done');
  assert(started.filter((m) => m.job === 'saved_cards' && m.apply === true).length === 2 && finished.filter((m) => m.job === 'saved_cards' && m.apply === true && typeof m.totals?.hidden === 'number').length === 2 && started.filter((m) => m.apply === false).length === 1,
    'each run is written to the audit trail once when it starts and once when it ends, with who ran it');

  console.log('\n[3] many small pieces, one result');
  for (const [, c] of mine) if (aCust.has(c.customer) || bCust.has(c.customer)) c.allow_redisplay = c.allow_redisplay === 'limited' ? 'always' : c.allow_redisplay;
  const whole = await runJob('saved_cards', false, admin.cookie);
  const small = await runJob('saved_cards', false, admin.cookie, { pieceMs: 0 });
  assert(whole.pieces === 1 && small.pieces > 5, `one piece when there is time, many when there is not (${small.pieces})`);
  assert(JSON.stringify(whole.totals) === JSON.stringify(small.totals) && JSON.stringify(whole.summary) === JSON.stringify(small.summary), 'the totals and the closing lines are the same either way');
  // The piece under it: stops after a customer, carries on after that one.
  const creds = { secretKey: 'sk_live_oneoffjobs', stripeAccount: `acct_oneoff_alpha_${S}` };
  const all = await hideSavedCardsForWorkspace({ workspaceId: A.wid, creds });
  let after = null; let steps = 0; const sum = { customers: 0, cards: 0, toHide: 0 };
  for (;;) {
    const p = await hideSavedCardsForWorkspace({ workspaceId: A.wid, creds, afterCustomerId: after, deadline: Date.now() - 1 });
    steps += 1; for (const k of Object.keys(sum)) sum[k] += p[k];
    if (!p.stoppedAfter) break;
    after = p.stoppedAfter;
    if (steps > 50) throw new Error('never finished');
  }
  assert(all.stoppedAfter === null && steps === 5 && sum.customers === all.customers && sum.cards === all.cards && sum.toHide === all.toHide && all.toHide === 7,
    `with no time left a business is done one customer at a time, and nothing is skipped or done twice (${steps} steps, ${sum.toHide} of ${all.toHide})`);

  console.log('\n[4] lesson files');
  const prog = (await sql`INSERT INTO programs (workspace_id, title, status) VALUES (${A.wid}, 'One-off course', 'published') RETURNING id`).rows[0].id;
  const item = (title, cols) => sql`INSERT INTO program_items (program_id, workspace_id, type, title, file_url, media_url, images, attachments)
    VALUES (${prog}, ${A.wid}, ${cols.type || 'video'}, ${title}, ${cols.file || null}, ${cols.media || null}, ${JSON.stringify(cols.images || [])}::jsonb, ${JSON.stringify(cols.attachments || [])}::jsonb)`;
  await item('L1', { media: fileUrl(A.wid, `v1-${S}.mp4`) });
  await item('L2', { media: fileUrl(A.wid, `v2-${S}.mp4`), images: [{ url: fileUrl(A.wid, `i2-${S}.png`), name: 'i.png' }] });
  await item('L3', { type: 'pdf', file: fileUrl(A.wid, `p3-${S}.pdf`), attachments: [{ url: fileUrl(A.wid, `a3-${S}.zip`), name: 'a.zip' }] });
  await item('L4', { type: 'post' });
  const beforeLessons = JSON.stringify(await lessons(A.wid));
  const fcheck = await runJob('course_files', false, admin.cookie);
  assert(fcheck.done && JSON.stringify(await lessons(A.wid)) === beforeLessons && copied.length === 0 && fcheck.totals.files >= 5 && fcheck.totals.lessonsToMove >= 3, `Check counts the files and moves none (${fcheck.totals.files} files in ${fcheck.totals.lessonsToMove} lessons)`);
  assert(fcheck.summary.some((l) => /^Lessons with files to move: \d+ \(\d+ files\)/.test(l)) && !fcheck.summary.some((l) => /^Files copied/.test(l)), 'and says so in its closing lines');
  const fsmall = await runJob('course_files', false, admin.cookie, { pieceMs: 0 });
  assert(fsmall.pieces > 3 && JSON.stringify(fsmall.totals) === JSON.stringify(fcheck.totals), `in small pieces it reads every lesson once (${fsmall.pieces} pieces, same totals)`);
  const fapply = await runJob('course_files', true, admin.cookie, { pieceMs: 0 });
  const moved = await lessons(A.wid);
  const urls = moved.flatMap((l) => [l.file_url, l.media_url, ...(l.images || []).map((f) => f.url), ...(l.attachments || []).map((f) => f.url)].filter(Boolean));
  assert(fapply.done && urls.length === 5 && urls.every((u) => MOVED(A.wid).test(u)), 'Apply, in small pieces, puts every file of every lesson on a new address in the business\'s own folder');
  assert(copied.filter((c) => c.from.includes(`-${S}.`)).length === 5 && moved.find((l) => l.images?.length)?.images[0].name === 'i.png', 'each file was copied once, and a file\'s name and the rest of the lesson are kept');
  const copiesBefore = copied.length;
  const fagain = await runJob('course_files', true, admin.cookie);
  assert(fagain.done && copied.length === copiesBefore && JSON.stringify(await lessons(A.wid)) === JSON.stringify(moved), 'a second Apply finds nothing to do');

  console.log('\n[5] a run that cannot work says so first');
  process.env.COURSE_FILE_LINKS = 'off';
  r = await call({ job: 'course_files', apply: true }, { cookie: admin.cookie });
  const stillCheck = await call({ job: 'course_files', apply: false, pieceMs: 0 }, { cookie: admin.cookie });
  delete process.env.COURSE_FILE_LINKS;
  assert(r.statusCode === 409 && /COURSE_FILE_LINKS/.test(r.body.error) && !/[–—]/.test(r.body.error) && stillCheck.statusCode === 200,
    'with lesson links switched off, moving files is refused (the new addresses would be handed out again); checking is still allowed');
  const token = process.env.BLOB_READ_WRITE_TOKEN; delete process.env.BLOB_READ_WRITE_TOKEN;
  r = await call({ job: 'course_files', apply: true }, { cookie: admin.cookie });
  process.env.BLOB_READ_WRITE_TOKEN = token;
  assert(r.statusCode === 409 && /storage is not set up/.test(r.body.error), 'with no storage key, moving files is refused before anything is read');

  console.log('\n[6] one implementation');
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const cardScript = read('scripts/hide-saved-cards-from-checkout.mjs'); const fileScript = read('scripts/rehome-course-files.mjs');
  assert(/sweepSavedCards\(\{ apply, onlyWorkspace, allowTestKey, verbose,/.test(cardScript) && /savedCardsSummary\(total, apply\)/.test(cardScript) && !/hideSavedCardsForWorkspace/.test(cardScript), 'the saved-cards script runs the same code as the button');
  assert(/moveCourseFiles\(\{ apply, onlyWorkspace, copyFile: blobCopier\(token\)/.test(fileScript) && /courseFilesSummary\(total, apply\)/.test(fileScript), 'so does the lesson-files script');
  const page = read('src/features/admin/AdminPage.jsx');
  assert(/<OneOffJobsCard\/>/.test(page) && /disabled=\{!!busy \|\| !checked\}/.test(page) && /confirmAction\(\{ title: job\.confirm/.test(page), 'the Admin page shows the card, keeps Apply off until a Check has been run, and asks before applying');
  const copy = page.slice(page.indexOf('const ONE_OFF_JOBS'), page.indexOf('// Production-readiness probe'));
  assert(!/[–—]/.test(copy) && !/anthropic|claude/i.test(copy), 'its wording has no long dashes');
  const limits = JSON.parse(read('vercel.json')).functions['api/admin/one-off-jobs.js'];
  const { PIECE_MS } = await import('../api/admin/one-off-jobs.js');
  assert(limits?.maxDuration >= 60 && PIECE_MS * 2 <= limits.maxDuration * 1000, 'a piece is given well under half the time the request is allowed');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of cleanupUsers) {
    await sql`DELETE FROM audit_events WHERE actor_user_id = ${id}`.catch(() => {});
    const ws = (await sql`SELECT id FROM workspaces WHERE owner_id = ${id}`.catch(() => ({ rows: [] }))).rows;
    for (const w of ws) {
      await sql`DELETE FROM program_items WHERE workspace_id = ${w.id}`.catch(() => {});
      await sql`DELETE FROM programs WHERE workspace_id = ${w.id}`.catch(() => {});
      await sql`DELETE FROM clients WHERE workspace_id = ${w.id}`.catch(() => {});
      await sql`DELETE FROM finance_settings WHERE workspace_id = ${w.id}`.catch(() => {});
      await sql`DELETE FROM workspaces WHERE id = ${w.id}`.catch(() => {});
    }
    await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  await sql`DELETE FROM rate_limits WHERE key LIKE 'admin:one-off-jobs:%'`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
