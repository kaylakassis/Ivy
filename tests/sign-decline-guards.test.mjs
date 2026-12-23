// Declining a document has the same guards as signing it.
//
// Signing ties every write to the link and to the state the link was read
// in. Declining did not: it read the link, then wrote "declined" with no
// conditions. A decline that arrived together with a signature (two tabs,
// a double tap) could land on top of it, leaving a completed, signed
// document marked declined with the signer's record overwritten. And a
// link past its expiry made the decline crash instead of answering.
//
// The decline request is held open between "read the link" and "write"
// (its body arrives late), so the overlap is exact, not a matter of luck.
//
//   [1] an expired link: answered "expired", nothing changes
//   [2] the signature lands first: the decline is refused and the
//       completed document is untouched
//   [3] the owner voids it first: it stays voided
//   [4] older single-signer documents: the same
//   [5] an ordinary decline still works, and tells the owner once
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sign-decline-guards.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import templatesHandler from '../api/documents/templates.js';
import sendHandler from '../api/documents/send.js';
import signHandler from '../api/sign/[token].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const outbox = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('api.resend.com')) {
    const body = JSON.parse(init.body || '{}');
    outbox.push({ to: [].concat(body.to).join(','), subject: body.subject, html: body.html || '' });
    return { ok: true, status: 200, json: async () => ({ id: 'em_test' }), text: async () => '{}' };
  }
  return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
};
const linkIn = (html) => (html.match(/\/sign\/([^"'\s<?]+)/) || [])[1];

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; }, writeHead(c) { this.statusCode = c; return this; } };
}
let ipN = 0;
const headers = (cookie) => ({ 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
  'user-agent': 'test-agent', 'x-forwarded-for': `198.18.35.${(ipN++ % 200) + 10}`, ...(cookie ? { cookie } : {}) });
const req = ({ method = 'GET', body = {}, query = {}, cookie } = {}) => ({ method, url: '/test', query, body, headers: headers(cookie) });

// A decline whose body arrives only when the test says so. The handler
// reads the link first, then waits here.
function heldDecline(token, body = {}) {
  const on = {};
  let reached;
  const waiting = new Promise((r) => { reached = r; });
  const request = { method: 'DELETE', url: '/test', query: { token }, headers: headers(),
    on(ev, fn) { on[ev] = fn; if (ev === 'end') reached(); return this; }, destroy() {} };
  const res = mockRes();
  const done = signHandler(request, res).then(() => res);
  return {
    // resolves once the handler has read the link and is waiting for the body
    atBody: () => Promise.race([waiting, done.then(() => { throw new Error(`decline finished early: ${res.statusCode} ${JSON.stringify(res.body)}`); })]),
    release: async () => { on.data?.(JSON.stringify(body)); on.end?.(); return done; },
    done,
  };
}

const STAMP = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const OWNER_EMAIL = `sdg-owner-${STAMP}@example.com`;
const MIA_EMAIL = `sdg-mia-${STAMP}@example.com`;

async function run() {
  await ensureSchemaApplied();
  const userId = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${OWNER_EMAIL}, 'x', 'Coach Kay', NOW()) RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(userId)}`;
  const wsId = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${userId}, 'Decline WS', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wsId}, 'Kay Coaching', ${`sdg-${STAMP}`}, 'UTC')
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${`sdg-${STAMP}`}`;
  const miaId = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wsId}, 'Member Mia', ${MIA_EMAIL}, 'active') RETURNING id`).rows[0].id;

  // A sent waiver and its signing link.
  const sendWaiver = async () => {
    let r = mockRes();
    await templatesHandler(req({ method: 'POST', cookie, body: { templateId: 'fitness-liability-waiver' } }), r);
    const doc = r.body.document;
    outbox.length = 0;
    r = mockRes();
    await sendHandler(req({ method: 'POST', cookie, body: { id: doc.id, recipients: [{ clientId: miaId }] } }), r);
    if (r.statusCode !== 200) throw new Error(`send failed ${r.statusCode} ${JSON.stringify(r.body)}`);
    const token = linkIn(outbox.find((m) => m.to.includes(MIA_EMAIL))?.html || '');
    if (!token) throw new Error('no signing link in the email');
    outbox.length = 0;
    return { id: doc.id, token };
  };
  const state = async (id) => {
    const d = (await sql`SELECT status, completed_at, declined_at, decline_reason, completion_hash, activity FROM documents WHERE id = ${id}`).rows[0];
    const s = (await sql`SELECT status, signed_at, declined_at, field_values FROM document_signers WHERE document_id = ${id} ORDER BY order_index`).rows;
    return { d, s };
  };
  const signIt = async (token) => {
    let r = mockRes();
    await signHandler(req({ method: 'GET', query: { token } }), r);
    const fields = (r.body.document.fields || []).filter((f) => (f.signerIndex || 0) === 0)
      .map((f) => ({ id: f.id, type: f.type, value: f.type === 'signature' ? 'Typed Name' : f.type === 'date' ? '2026-09-11' : 'ok' }));
    r = mockRes();
    await signHandler(req({ method: 'POST', query: { token }, body: { fields, consent: true } }), r);
    return r;
  };
  const ownerNotes = async () => (await sql`SELECT title FROM notifications WHERE user_id = ${userId} AND title = 'Document declined'`).rows.length;
  const declineMails = () => outbox.filter((m) => /declined/i.test(m.subject || '')).length;

  console.log('\n[1] an expired link');
  const a = await sendWaiver();
  await sql`UPDATE document_signers SET token_expires_at = NOW() - INTERVAL '1 day' WHERE document_id = ${a.id}`;
  let r = mockRes();
  await signHandler(req({ method: 'DELETE', query: { token: a.token }, body: { reason: 'no' } }), r);
  assert(r.statusCode === 410 && r.body?.expired === true && /expired/i.test(r.body?.error || ''), `answered "expired", not a server error (${r.statusCode} ${JSON.stringify(r.body).slice(0, 90)})`);
  let st = await state(a.id);
  assert(st.d.status === 'sent' && st.s[0].status !== 'declined', 'nothing is declined');
  r = mockRes();
  await signHandler(req({ method: 'DELETE', query: { token: 'x'.repeat(40) }, body: {} }), r);
  assert(r.statusCode === 404, 'an unknown link is "not found", as before');

  console.log('\n[2] the signature lands first');
  const b = await sendWaiver();
  let held = heldDecline(b.token, { reason: 'changed my mind' });
  await held.atBody();                       // decline has read the link and is waiting
  r = await signIt(b.token);                 // the signature completes in the meantime
  assert(r.statusCode === 200 && r.body?.completed === true, `the document is signed (${r.statusCode})`);
  const before = await state(b.id);
  outbox.length = 0;
  const notesBefore = await ownerNotes();
  r = await held.release();                  // now the decline writes
  assert(r.statusCode === 400 && /already been used/.test(r.body?.error || ''), `the decline is refused (${r.statusCode} ${r.body?.error})`);
  st = await state(b.id);
  assert(st.d.status === 'completed' && st.d.declined_at === null && st.d.decline_reason === null, `the document is still completed (${st.d.status})`);
  assert(st.d.completion_hash === before.d.completion_hash && !!st.d.completion_hash, 'with its completion record intact');
  assert(st.s[0].status === 'completed' && st.s[0].declined_at === null && String(st.s[0].signed_at) === String(before.s[0].signed_at), `the signer's record still says signed (${st.s[0].status})`);
  assert(JSON.stringify(st.s[0].field_values) === JSON.stringify(before.s[0].field_values), 'with the signature they gave');
  assert(!(st.d.activity || []).some((x) => x.kind === 'declined'), 'the history has no "declined" line');
  await new Promise((res) => setTimeout(res, 400));
  assert(declineMails() === 0 && (await ownerNotes()) === notesBefore, 'nobody is told it was declined');

  console.log('\n[3] the owner voids it first');
  const c = await sendWaiver();
  held = heldDecline(c.token, { reason: 'no thanks' });
  await held.atBody();
  await sql`UPDATE documents SET status = 'voided', sign_token_hash = NULL WHERE id = ${c.id}`;
  r = await held.release();
  st = await state(c.id);
  assert(r.statusCode === 400 && st.d.status === 'voided', `the document stays voided (${r.statusCode} ${st.d.status})`);
  assert(declineMails() === 0, 'and no "declined" notice goes out');

  console.log('\n[4] an older single-signer document');
  const mkLegacy = async () => {
    const token = crypto.randomBytes(24).toString('hex');
    const id = (await sql`INSERT INTO documents (workspace_id, name, kind, content_html, fields, recipient_client_id, recipient_name, recipient_email, status, sign_token_hash, sent_at)
      VALUES (${wsId}, 'Old Waiver', 'written', '<p>Terms</p>', '[]'::jsonb, ${miaId}, 'Member Mia', ${MIA_EMAIL}, 'sent', ${crypto.createHash('sha256').update(token).digest('hex')}, NOW()) RETURNING id`).rows[0].id;
    return { id, token };
  };
  const one = async (id) => (await sql`SELECT status, completed_at, declined_at, sign_token_hash FROM documents WHERE id = ${id}`).rows[0];
  const l1 = await mkLegacy();
  held = heldDecline(l1.token, { reason: 'no' });
  await held.atBody();
  // What signing does when it lands.
  await sql`UPDATE documents SET status = 'completed', completed_at = NOW(), sign_token_hash = NULL WHERE id = ${l1.id} AND status = 'sent'`;
  outbox.length = 0;
  r = await held.release();
  let row = await one(l1.id);
  assert(r.statusCode === 400 && row.status === 'completed' && row.declined_at === null, `signed first: it stays completed (${r.statusCode} ${row.status})`);
  assert(declineMails() === 0, 'and nobody is told it was declined');
  const l2 = await mkLegacy();
  r = mockRes();
  await signHandler(req({ method: 'DELETE', query: { token: l2.token }, body: { reason: 'not for me' } }), r);
  row = await one(l2.id);
  assert(r.statusCode === 200 && row.status === 'declined' && row.sign_token_hash === null, `an ordinary decline works (${r.statusCode} ${row.status})`);
  r = mockRes();
  await signHandler(req({ method: 'DELETE', query: { token: l2.token }, body: {} }), r);
  assert(r.statusCode === 404, 'and its link is spent');

  console.log('\n[5] an ordinary decline of a current document');
  const d = await sendWaiver();
  const notes0 = await ownerNotes();
  r = mockRes();
  await signHandler(req({ method: 'DELETE', query: { token: d.token }, body: { reason: 'Not the right time' } }), r);
  await new Promise((res) => setTimeout(res, 500));
  st = await state(d.id);
  assert(r.statusCode === 200, `accepted (${r.statusCode} ${JSON.stringify(r.body).slice(0, 80)})`);
  assert(st.d.status === 'declined' && st.d.decline_reason === 'Not the right time' && st.s[0].status === 'declined', 'the document and the signer are declined, with the reason');
  assert((st.d.activity || []).filter((x) => x.kind === 'declined').length === 1, 'one line in the history');
  assert((await ownerNotes()) === notes0 + 1 && outbox.filter((m) => m.to.includes(OWNER_EMAIL)).length === 1, 'the owner is told once');
  r = await signIt(d.token).catch((e) => ({ statusCode: 404, err: e.message }));
  assert(r.statusCode === 404 || r.statusCode === 400, 'the link can no longer be used to sign');
  // Two declines at once: one takes effect.
  const e = await sendWaiver();
  const two = await Promise.all([0, 1].map(async () => { const x = mockRes(); await signHandler(req({ method: 'DELETE', query: { token: e.token }, body: { reason: 'twice' } }), x); return x.statusCode; }));
  await new Promise((res) => setTimeout(res, 500));
  st = await state(e.id);
  assert(two.filter((x) => x === 200).length === 1 && (st.d.activity || []).filter((x) => x.kind === 'declined').length === 1, `two declines at once count once (${two.join()})`);

  await sql`DELETE FROM notifications WHERE user_id = ${userId}`;
  await sql`DELETE FROM workspaces WHERE id = ${wsId}`;
  await sql`DELETE FROM users WHERE id = ${userId}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
