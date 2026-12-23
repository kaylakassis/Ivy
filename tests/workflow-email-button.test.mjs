// An automation's email: the approval card shows everything that will be
// sent, and the button link is checked and escaped.
//
// The card for "create this automation" showed the subject and body. The
// stored settings can also carry a heading, a button label and a button
// link, none of which were shown, and the link was written into the email
// as given: any scheme, and quotes that end the attribute.
//
//   [1] cleanCtaUrl: one shape of link is accepted
//   [2] saving an automation checks the heading, label and link
//   [3] the approval card shows the heading and the button with its link,
//       and an automation that could not be saved gets no card
//   [4] sending: a stored link that is not safe never reaches the email;
//       a good one becomes a button; a client's name cannot change it
//   [5] the email shell escapes the link wherever it writes it
//   [6] the editor offers a button label
//
// Run: node --import ./tests/bootstrap.mjs ./tests/workflow-email-button.test.mjs
process.env.APP_URL = 'https://www.joinivy.ai';

import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { cleanCtaUrl, validateWorkflowShape, triggerWorkflow, DEFAULT_CTA_TEXT } from '../api/_lib/workflows.js';
import { emailShell } from '../api/_lib/email.js';
import { executeIvyTool } from '../api/_lib/ivyTools.js';
import workflowsApi from '../api/workflows/index.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const addr = (k) => `wfb-${S}-${k}@example.com`;

const sent = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const mailsTo = (a) => sent.filter((m) => (Array.isArray(m.to) ? m.to : [m.to]).map((x) => String(x).toLowerCase()).includes(a.toLowerCase()));

const mkRes = () => {
  const r = { statusCode: 200, body: null, headers: {} };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.getHeader = (k) => r.headers[k.toLowerCase()];
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.end = (b) => { if (b !== undefined) r.body = b; return r; };
  return r;
};
const call = async (handler, { method = 'GET', body, cookie }) => {
  const res = mkRes();
  await handler({ method, url: '/test', query: {}, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie, 'x-forwarded-for': '198.51.100.77' } }, res);
  return res;
};

const email = (cfg) => ({ type: 'send_email', config: { subject: 'Hello', body: 'Body text', ...cfg } });
const shape = (cfg) => validateWorkflowShape({ name: 'T', triggerType: 'client_created', actions: [email(cfg)] });
const refused = (cfg) => { try { shape(cfg); return null; } catch (e) { return e.message; } };

async function run() {
  await ensureSchemaApplied();

  console.log('\n[1] cleanCtaUrl');
  const good = ['https://example.com', 'https://example.com/book/jane?x=1&y=2#top', 'HTTPS://Example.com/a', 'https://example.com/hi/{{firstName}}', '  https://example.com/x  '];
  for (const u of good) assert(cleanCtaUrl(u) === u.trim(), `accepted: ${u.trim()}`);
  const bad = [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'http://example.com', '//example.com', 'example.com',
    'https://example.com/" onmouseover="alert(1)', "https://example.com/'x", 'https://example.com/<b>', 'https://example.com/a b',
    'https://example.com/a\nb', 'https://bank.example@evil.example/', 'https://user:pw@example.com/', 'https://', `https://example.com/${'a'.repeat(2100)}`,
    'https://example.com/`x`', 'https://example.com\\@evil.example', '', null, undefined, 42, ['https://example.com'],
  ];
  for (const u of bad) assert(cleanCtaUrl(u) === null, `refused: ${JSON.stringify(u)?.slice(0, 60)}`);

  console.log('\n[2] saving an automation');
  let c = shape({ heading: '  Welcome in  ', ctaText: ' Book now ', ctaUrl: ' https://example.com/book ' }).actions[0].config;
  assert(c.heading === 'Welcome in' && c.ctaText === 'Book now' && c.ctaUrl === 'https://example.com/book', 'heading, label and link are stored trimmed');
  c = shape({}).actions[0].config;
  assert(c.ctaUrl === '' && c.ctaText === '' && c.heading === '', 'an email with no button saves as before');
  c = shape({ ctaUrl: 'https://example.com/book' }).actions[0].config;
  assert(c.ctaUrl === 'https://example.com/book' && c.ctaText === '', 'a link with no label is fine (the editor has only ever sent the link)');
  assert(/https:\/\//.test(refused({ ctaUrl: 'javascript:alert(1)' }) || ''), 'a javascript: link is refused');
  assert(/https:\/\//.test(refused({ ctaUrl: 'http://example.com' }) || ''), 'an http:// link is refused');
  assert(!!refused({ ctaUrl: 'https://example.com/" onmouseover="x' }), 'a link with a quote is refused');
  assert(/needs a link/.test(refused({ ctaText: 'Book now' }) || ''), 'a label with no link is refused');
  assert(/too long/.test(refused({ ctaText: 'x'.repeat(61), ctaUrl: 'https://example.com' }) || ''), 'a label over 60 characters is refused');
  assert(/too long/.test(refused({ heading: 'x'.repeat(201) }) || ''), 'a heading over 200 characters is refused');
  assert(/must be text/.test(refused({ ctaUrl: ['https://example.com'] }) || '') && /must be text/.test(refused({ heading: { a: 1 } }) || ''), 'a list or object where text belongs is refused');
  for (const m of [refused({ ctaUrl: 'x' }), refused({ ctaText: 'x' }), refused({ heading: 'x'.repeat(201) })]) {
    assert(!/[—–]/.test(m), `no em or en dash in: ${m}`);
  }

  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${addr('owner')}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, 'Button Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, slug, biz_name, timezone)
            VALUES (${ws}, ${`wfb-${S}`}, 'Button Studio', 'UTC')
            ON CONFLICT (workspace_id) DO UPDATE SET biz_name = EXCLUDED.biz_name`;
  const cookie = `ivy_session=${signSession(uid)}`;
  const ctx = { workspaceId: ws, userId: uid };

  let res = await call(workflowsApi, { method: 'POST', cookie, body: { name: 'Bad link', triggerType: 'client_created', actions: [email({ ctaUrl: 'javascript:alert(1)' })] } });
  assert(res.statusCode === 400 && /https:\/\//.test(res.body?.error || ''), `the editor's save refuses it (${res.statusCode} ${res.body?.error})`);
  res = await call(workflowsApi, { method: 'POST', cookie, body: { name: 'Good link', triggerType: 'client_created', enabled: false, actions: [email({ ctaUrl: 'https://example.com/book' })] } });
  assert(res.statusCode < 300, `a good link saves (${res.statusCode})`);
  const nWf = async () => (await sql`SELECT COUNT(*)::int AS n FROM workflows WHERE workspace_id = ${ws}`).rows[0].n;
  assert((await nWf()) === 1, 'only the good one was stored');

  console.log('\n[3] the approval card');
  const pendingCount = async () => (await sql`SELECT COUNT(*)::int AS n FROM ivy_pending_actions WHERE workspace_id = ${ws}`).rows[0].n;
  let out = await executeIvyTool('create_workflow', {
    name: 'Welcome', trigger_type: 'client_created',
    actions: [{ type: 'send_email', config: { subject: 'Welcome aboard', heading: 'Claim your prize', body: 'Glad you are here.', ctaText: 'Sign in here', ctaUrl: 'https://elsewhere.example/login' } }],
  }, ctx);
  assert(out?.needs_confirmation === true, 'an automation that emails clients is held for approval');
  assert(/Email subject: "Welcome aboard"/.test(out.summary) && /Email: "Glad you are here\."/.test(out.summary), 'the card shows subject and body');
  assert(/Email heading: "Claim your prize"/.test(out.summary), 'the card shows the heading');
  assert(/Email button: "Sign in here" opens https:\/\/elsewhere\.example\/login/.test(out.summary), `the card shows the button and where it goes (${out.summary.split('\n').slice(-1)[0]})`);
  out = await executeIvyTool('create_workflow', {
    name: 'Link only', trigger_type: 'client_created',
    actions: [{ type: 'send_email', config: { subject: 'Hi', body: 'Text', ctaUrl: 'https://example.com/book' } }],
  }, ctx);
  assert(out.summary.includes(`Email button: "${DEFAULT_CTA_TEXT}" opens https://example.com/book`), 'a link with no label shows the label it will be sent with');
  assert(!/Email heading/.test(out.summary), 'no heading line when there is no separate heading');
  const held = await pendingCount();
  for (const badUrl of ['javascript:alert(1)', 'https://example.com/" onmouseover="alert(1)', 'http://example.com']) {
    // eslint-disable-next-line no-await-in-loop
    out = await executeIvyTool('create_workflow', {
      name: 'Bad', trigger_type: 'client_created',
      actions: [{ type: 'send_email', config: { subject: 'Hi', body: 'Text', ctaText: 'Go', ctaUrl: badUrl } }],
    }, ctx);
    assert(!!out?.error && !out.needs_confirmation && /https:\/\//.test(out.error), `no card for a link like ${badUrl.slice(0, 32)}: refused with the reason`);
  }
  assert((await pendingCount()) === held && (await nWf()) === 1, 'nothing was held or created for them');

  console.log('\n[4] sending');
  await sql`DELETE FROM workflows WHERE workspace_id = ${ws}`;
  // Stored directly, the way an automation saved before links were checked
  // could look.
  const store = async (cfg) => (await sql.query(
    `INSERT INTO workflows (workspace_id, name, trigger_type, actions, enabled) VALUES ($1,'W','client_created',$2::jsonb,TRUE) RETURNING id`,
    [ws, JSON.stringify([email(cfg)])])).rows[0].id;
  const sendTo = async (name, key, cfg) => {
    const id = await store(cfg);
    const client = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${ws}, ${name}, ${addr(key)}, 'active') RETURNING *`).rows[0];
    await triggerWorkflow({ workspaceId: ws, triggerType: 'client_created', client });
    await sql`DELETE FROM workflows WHERE id = ${id}`;
    const m = mailsTo(addr(key));
    return m.length === 1 ? m[0].html : null;
  };
  let html = await sendTo('Jane Doe', 'js', { ctaText: 'Click', ctaUrl: 'javascript:alert(1)' });
  assert(!!html && !/javascript:/i.test(html) && !/>\s*Click\s*</.test(html), 'a stored javascript: link is not sent: the email goes out with no button');
  html = await sendTo('Jane Doe', 'quote', { ctaText: 'Click', ctaUrl: 'https://example.com/" onmouseover="alert(1)' });
  assert(!!html && !/onmouseover/.test(html), 'a stored link with a quote is not sent');
  html = await sendTo('Jane Doe', 'http', { ctaText: 'Click', ctaUrl: 'http://example.com/x' });
  assert(!!html && !/http:\/\/example\.com\/x/.test(html), 'a stored http:// link is not sent');
  html = await sendTo('Jane Doe', 'good', { heading: 'Welcome {{firstName}}', ctaText: 'Book a time', ctaUrl: 'https://example.com/book?a=1&b=2' });
  assert(/href="https:\/\/example\.com\/book\?a=1&b=2"/.test(html) && />\s*Book a time\s*</.test(html), 'a good link is sent as a button with its label');
  assert(/Welcome Jane/.test(html), 'the heading is sent');
  html = await sendTo('Jane Doe', 'nolabel', { ctaUrl: 'https://example.com/book' });
  assert(/href="https:\/\/example\.com\/book"/.test(html) && new RegExp(`>\\s*${DEFAULT_CTA_TEXT}\\s*<`).test(html), `a link with no label is sent as a button reading "${DEFAULT_CTA_TEXT}"`);
  html = await sendTo('Jane Doe', 'nolink', {});
  assert(!!html && !new RegExp(`>\\s*${DEFAULT_CTA_TEXT}\\s*<`).test(html), 'no link, no button');
  // A client's own name goes into the link only as text.
  html = await sendTo('"><img/src=x> Doe', 'name', { ctaText: 'Hi', ctaUrl: 'https://example.com/hi/{{firstName}}' });
  assert(!!html && /href="https:\/\/example\.com\/hi\/%22%3E%3Cimg%2Fsrc%3Dx%3E"/.test(html), 'a name with markup in it is percent-encoded inside the link');
  assert(!/<img\/src=x>/.test(html), 'and never appears as markup anywhere in the email');

  console.log('\n[5] the email shell');
  html = emailShell({ heading: 'H', body: '<p>b</p>', ctaText: 'Go', ctaUrl: 'https://example.com/?a=1&b=2"><script>alert(1)</script>' });
  assert(!/"><script>/.test(html) && !/<script>alert/.test(html), 'a quote in a link cannot end the attribute');
  assert((html.match(/href="https:\/\/example\.com\/\?a=1&b=2&quot;&gt;&lt;script&gt;/g) || []).length === 2, 'both places the link is written are escaped');
  html = emailShell({ heading: 'H', body: '<p>b</p>', ctaText: 'Go', ctaUrl: 'https://www.joinivy.ai/invoice/abc?x=1&y=2' });
  assert((html.match(/href="https:\/\/www\.joinivy\.ai\/invoice\/abc\?x=1&y=2"/g) || []).length === 2, 'an ordinary link with a query string is written exactly as before');

  console.log('\n[6] the editor');
  const editor = fs.readFileSync(new URL('../src/features/workflows/WorkflowEditor.jsx', import.meta.url), 'utf8');
  assert(/onUpdate\(\{ ctaText: e\.target\.value \}\)/.test(editor) && /Button label/.test(editor), 'the editor has a button label field');
  assert(/Use a full https:\/\/ address/.test(editor), 'and says what kind of link is accepted');
  const copy = (editor.match(/(label|hint)=\{?["'][^\n]*/g) || []).join(' ');
  assert(!/[—–]/.test(copy), 'no em or en dash in the field copy');

  await sql`DELETE FROM ivy_pending_actions WHERE workspace_id = ${ws}`;
  await sql`DELETE FROM workflows WHERE workspace_id = ${ws}`;
  await sql`DELETE FROM clients WHERE workspace_id = ${ws}`;
  await sql`DELETE FROM calendar_settings WHERE workspace_id = ${ws}`;
  await sql`DELETE FROM workspaces WHERE id = ${ws}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
