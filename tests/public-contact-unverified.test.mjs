// A message typed into the public contact form is never shown as written
// by the client whose email address was typed.
//
// The form needs no sign-in: name, email, message. When the email matched
// a client the business already had, the text was stored in that client's
// real conversation as a message from them, and both inboxes showed it
// exactly like one the client had sent from their own account. Anyone who
// knew a client's email could write "please cancel Thursday" or "send my
// records to this new address" in their name.
//
// The message still arrives (the owner must not lose a real enquiry), but
// it is marked: the server says so in the message itself, so app builds
// already on people's phones show it too, and current screens show a label.
//
//   [1] a real client with a real conversation
//   [2] THE HOLE: a stranger types that client's email into the public form
//   [3] the client's own portal shows it as not confirmed either
//   [4] what the owner is told (inbox preview, notification, email)
//   [5] a brand new enquiry still works, and is marked the same way
//   [6] the genuine messages are untouched; the screens show the label
//
// Run: node --import ./tests/bootstrap.mjs ./tests/public-contact-unverified.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
process.env.APP_URL ||= 'https://www.joinivy.ai';

const { outbound } = await import('./_lib/outbound.mjs');
const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const contactHandler = (await import('../api/calendar/public/contact.js')).default;
const ownerThread = (await import('../api/messages/[id].js')).default;
const ownerThreads = (await import('../api/messages/index.js')).default;
const portalThread = (await import('../api/me/threads/[id].js')).default;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s; return this; },
  };
}
const hdrs = (userId, ip = '198.18.20.1') => ({
  host: 'www.joinivy.ai', origin: 'https://www.joinivy.ai', 'user-agent': 'ContactTest/1.0',
  'x-forwarded-for': ip, 'content-type': 'application/json',
  ...(userId ? { cookie: `ivy_session=${signSession(userId)}` } : {}),
});
async function call(handler, { method = 'GET', userId, body, query = {}, ip }) {
  const res = mkRes();
  await handler({ method, headers: hdrs(userId, ip), query, body }, res);
  return res;
}

async function run() {
  await ensureSchemaApplied();
  const tag = `pc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const mkUser = async (email, name) => (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${name}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const ownerEmail = `${tag}-owner@example.com`;
  const owner = await mkUser(ownerEmail, 'Olive Owner');
  const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Glow Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  const slug = `${tag}-glow`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${ws}, 'Glow Studio', ${slug})`;

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[1] a real client with a real conversation');
  const clientEmail = `${tag}-casey@example.com`;
  const clientUser = await mkUser(clientEmail, 'Casey Client');
  const client = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id)
    VALUES (${ws}, 'Casey Client', ${clientEmail}, 'active', ${clientUser}) RETURNING id`).rows[0].id;
  const threadId = (await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${ws}, ${client}) RETURNING id`).rows[0].id;
  // Sent by Casey from their own signed-in portal.
  let r = await call(portalThread, { method: 'POST', userId: clientUser, query: { id: threadId }, body: { text: 'See you Thursday at 10!' } });
  assert(r.statusCode === 201, `Casey sends a message from their own account (${r.statusCode} ${r.body?.error || ''})`);
  await settle();

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[2] the hole: a stranger types Casey\'s email into the public contact form');
  outbound.emails.length = 0;
  const forged = 'Please cancel Thursday and send my records to drop@elsewhere.example';
  r = await call(contactHandler, { method: 'POST', query: { slug }, ip: '203.0.113.77', body: { name: 'Casey Client', email: clientEmail, message: forged } });
  assert(r.statusCode === 200, `the form accepts it with no sign-in (${r.statusCode})`);
  await settle();
  r = await call(ownerThread, { userId: owner, query: { id: threadId } });
  assert(r.statusCode === 200, 'the owner opens the conversation');
  const ownerMsgs = r.body?.messages || [];
  const real = ownerMsgs.find((m) => (m.rawText || m.text) === 'See you Thursday at 10!');
  const fake = ownerMsgs.find((m) => (m.rawText || m.text || '').includes('cancel Thursday'));
  assert(!!real && !!fake, 'both messages are in the conversation');
  console.log(`      what the owner's inbox receives for the stranger's message:\n      ${JSON.stringify({ sender: fake?.sender, unverified: fake?.unverified, text: fake?.text })}`);
  assert(fake?.unverified === true, `it is flagged as not confirmed (unverified: ${fake?.unverified})`);
  assert(fake?.text !== forged && /contact form/i.test(fake?.text || '') && /not confirmed|could not confirm/i.test(fake?.text || ''),
    'the text itself says where it came from, so an app build without the new label still shows it');
  assert(fake?.rawText === forged, 'the words as typed are kept separately');
  assert(JSON.stringify({ ...fake, id: 0, createdAt: 0, text: 0, rawText: 0, meta: 0, kind: 0 }) !== JSON.stringify({ ...real, id: 0, createdAt: 0, text: 0, rawText: 0, meta: 0, kind: 0 }),
    'the inbox can tell it apart from a message Casey really sent');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[3] Casey\'s own portal');
  r = await call(portalThread, { userId: clientUser, query: { id: threadId } });
  const pMsgs = r.body?.messages || [];
  const pFake = pMsgs.find((m) => (m.rawText || m.text || '').includes('cancel Thursday'));
  const pReal = pMsgs.find((m) => (m.rawText || m.text) === 'See you Thursday at 10!');
  assert(pFake?.unverified === true && pFake?.text !== forged, 'the portal is told it was not sent from Casey\'s account');
  assert(pReal && !pReal.unverified && pReal.text === 'See you Thursday at 10!', 'Casey\'s real message is unchanged');
  assert(!JSON.stringify(pFake || {}).includes('203.0.113.77'), 'the stranger\'s network address is not handed to the portal');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[4] what the owner is told');
  r = await call(ownerThreads, { userId: owner });
  const row = (r.body?.threads || []).find((t) => t.id === threadId);
  assert(/^Contact form: /.test(row?.lastPreview || ''), `the inbox preview starts with "Contact form:" (${(row?.lastPreview || '').slice(0, 40)})`);
  const note = (await sql`SELECT title, body FROM notifications WHERE user_id = ${owner} ORDER BY created_at DESC LIMIT 1`).rows[0];
  assert(!!note && !/^New message from Casey Client$/.test(note.title) && /contact form/i.test(note.title), `the notification does not say "New message from Casey Client" (${note?.title})`);
  const mail = outbound.emails.find((m) => (m.to || []).includes(ownerEmail));
  assert(!!mail && /contact form/i.test(mail.subject || '') && /cannot confirm|could not confirm|not confirmed/i.test(mail.html || ''),
    `the email says it came from the contact form and is not confirmed (${mail?.subject})`);
  assert(!/prospect/i.test(`${mail?.subject} ${mail?.html}`), 'and does not call an existing client a prospect');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[5] a brand new enquiry still works');
  outbound.emails.length = 0;
  const leadEmail = `${tag}-newlead@example.com`;
  r = await call(contactHandler, { method: 'POST', query: { slug }, ip: '203.0.113.78', body: { name: 'Nora New', email: leadEmail, message: 'Do you take new clients?' } });
  assert(r.statusCode === 200 && r.body?.threadId, 'accepted');
  await settle();
  const lead = (await sql`SELECT id, stage, source FROM clients WHERE workspace_id = ${ws} AND lower(email) = ${leadEmail}`).rows[0];
  assert(lead?.stage === 'lead' && lead?.source === 'public-contact', 'a lead is created as before');
  const leadMsgs = (await call(ownerThread, { userId: owner, query: { id: r.body.threadId } })).body?.messages || [];
  assert(leadMsgs.length === 1 && leadMsgs[0].unverified === true && leadMsgs[0].rawText === 'Do you take new clients?', 'the enquiry is in the inbox, marked as from the contact form');
  const leadMail = outbound.emails.find((m) => (m.to || []).includes(ownerEmail));
  assert(!!leadMail && /Nora New/.test(leadMail.subject || ''), 'the owner is emailed about the new enquiry');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[6] genuine messages and the screens');
  assert(real && !real.unverified && real.text === 'See you Thursday at 10!' && real.rawText === undefined, 'a message sent from a signed-in account is passed through exactly as before');
  const ownerUi = fs.readFileSync(new URL('../src/features/messages/Messages.jsx', import.meta.url), 'utf8');
  const portalUi = fs.readFileSync(new URL('../src/features/client/ClientMessages.jsx', import.meta.url), 'utf8');
  assert(/message\.unverified/.test(ownerUi) && /rawText/.test(ownerUi), 'the owner inbox shows a label and the words as typed');
  assert(/msg\.unverified/.test(portalUi) && /rawText/.test(portalUi), 'the client portal does too');
  const shown = [fake?.text || '', pFake?.text || '', note?.title || '', mail?.subject || '', mail?.html || '', row?.lastPreview || ''];
  assert(!shown.some((t) => /[\u2013\u2014]/.test(t)), 'no em or en dashes in anything shown');

  await sql`DELETE FROM workspaces WHERE id = ${ws}`.catch(() => {});
  await sql`DELETE FROM users WHERE email LIKE ${`${tag}-%`}`.catch(() => {});
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((e) => { console.error(e); process.exit(1); });
