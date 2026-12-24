// A website form's webhook does not follow redirects.
//
// The owner's webhook address is checked before the form's data is sent
// to it: https only, and not an internal or private address. But only
// that first address was checked. The request then followed any redirect
// the other end answered with, so a public address could bounce the
// request (and the form's contents) on to an internal one.
//
//   [1] why it matters: a request that follows redirects reaches the
//       second address; one that does not, does not (two local servers)
//   [2] the form's webhook is sent without following redirects
//   [3] a redirect answer is recorded as a failed delivery, with the
//       submission still saved
//   [4] an ordinary webhook still delivers; an internal address is still
//       refused before anything is sent
//
// Run: node --import ./tests/bootstrap.mjs ./tests/form-webhook-redirect.test.mjs
process.env.APP_URL ||= 'https://www.joinivy.ai';
import http from 'node:http';
import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { fetchWithTimeout } from '../api/_lib/fetchTimeout.js';
import formHandler from '../api/website/form-submission.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const realFetch = globalThis.fetch;

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
let ipN = 1;
const submit = async (handle, formId, payload = { name: 'Vera Visitor', email: 'vera@example.com', message: 'Hello' }) => {
  const res = mkRes();
  await formHandler({ method: 'POST', url: '/t', query: {}, body: { handle, formId, payload },
    headers: { 'content-type': 'application/json', origin: 'https://www.joinivy.ai', host: 'www.joinivy.ai', 'x-forwarded-for': `198.18.36.${(ipN++ % 250) + 1}` } }, res);
  return res;
};
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });

async function run() {
  await ensureSchemaApplied();

  console.log('\n[1] why it matters');
  let innerHits = 0;
  const inner = await listen((q, a) => { innerHits++; a.writeHead(200, { 'content-type': 'application/json' }); a.end('{"secret":"internal"}'); });
  const outer = await listen((q, a) => { a.writeHead(307, { Location: `http://127.0.0.1:${inner.address().port}/latest/meta-data` }); a.end(); });
  const outerUrl = `http://127.0.0.1:${outer.address().port}/hook`;
  let r = await fetchWithTimeout(outerUrl, { method: 'POST', body: '{}' }, 4000);
  assert(r.status === 200 && innerHits === 1, 'a request that follows redirects lands on the second address');
  r = await fetchWithTimeout(outerUrl, { method: 'POST', body: '{}', redirect: 'manual' }, 4000);
  assert(r.status === 307 && innerHits === 1, 'one sent with redirects off stops at the first answer and never reaches it');
  await new Promise((x) => inner.close(x)); await new Promise((x) => outer.close(x));

  console.log('\n[2] the form\'s webhook');
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`fwr-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, 'Hook Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const handle = `fwr${S}`.toLowerCase();
  // Public addresses given as numbers, so no name has to be looked up.
  const HOOK = 'https://93.184.216.34/hooks/ivy';
  const dests = [
    { formId: 'contact', type: 'webhook', config: { url: HOOK } },
    { formId: 'inside', type: 'webhook', config: { url: 'https://169.254.169.254/latest/meta-data' } },
    { formId: 'loop', type: 'webhook', config: { url: 'https://127.0.0.1/x' } },
  ];
  const siteId = (await sql`INSERT INTO websites (workspace_id, handle, business_name, template, sections, pages, visibility, published_at, form_destinations)
    VALUES (${wid}, ${handle}, 'Hook Studio', 'clean', '[]'::jsonb, '[]'::jsonb, 'public', NOW(), ${JSON.stringify(dests)}::jsonb) RETURNING id`).rows[0].id;
  const last = async () => (await sql`SELECT delivered, delivery_err, payload FROM website_form_submissions WHERE website_id = ${siteId} ORDER BY submitted_at DESC LIMIT 1`).rows[0];
  const count = async () => (await sql`SELECT COUNT(*)::int AS n FROM website_form_submissions WHERE website_id = ${siteId}`).rows[0].n;

  const calls = [];
  let answer = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (s.startsWith('https://93.184.216.34') || s.includes('169.254.') || s.includes('127.0.0.1')) { calls.push({ url: s, init }); return answer(s, init); }
    return new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let res = await submit(handle, 'contact');
  assert(res.statusCode === 200, `the submission is accepted (${res.statusCode} ${JSON.stringify(res.body).slice(0, 80)})`);
  assert(calls.length === 1 && calls[0].url === HOOK && calls[0].init.method === 'POST', 'the webhook is called once, at the address the owner set');
  assert(calls[0].init.redirect === 'manual', `with redirects switched off (redirect: ${calls[0].init.redirect})`);
  const sentBody = JSON.parse(calls[0].init.body);
  assert(sentBody.site === handle && sentBody.formId === 'contact' && sentBody.payload.name === 'Vera Visitor', 'carrying the form as before');
  let row = await last();
  assert(row.delivered === true && row.delivery_err === null, 'and is recorded as delivered');

  console.log('\n[3] the other end answers with a redirect');
  for (const status of [301, 302, 303, 307, 308]) {
    calls.length = 0;
    answer = () => new Response(null, { status, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
    // eslint-disable-next-line no-await-in-loop
    res = await submit(handle, 'contact');
    // eslint-disable-next-line no-await-in-loop
    row = await last();
    assert(res.statusCode === 200 && calls.length === 1 && row.delivered === false && /redirect/i.test(row.delivery_err || ''),
      `${status}: one request, nothing followed, recorded as not delivered (${row.delivery_err})`);
  }
  assert(row.payload?.name === 'Vera Visitor', 'the submission itself is still saved for the owner');
  assert(!/[—–]/.test(row.delivery_err || ''), 'no em or en dash in the reason');

  console.log('\n[4] unchanged');
  calls.length = 0;
  answer = () => new Response('nope', { status: 500 });
  res = await submit(handle, 'contact');
  row = await last();
  assert(row.delivered === false && /Webhook returned 500/.test(row.delivery_err || ''), 'an error answer is recorded as before');
  calls.length = 0;
  answer = () => new Response('{}', { status: 200 });
  const n0 = await count();
  res = await submit(handle, 'inside');
  row = await last();
  assert(calls.length === 0 && row.delivered === false && (await count()) === n0 + 1, `an internal address is refused before anything is sent (${row.delivery_err})`);
  res = await submit(handle, 'loop');
  row = await last();
  assert(calls.length === 0 && row.delivered === false, 'so is this machine\'s own address');

  console.log('\n[5] source');
  const src = fs.readFileSync(new URL('../api/website/form-submission.js', import.meta.url), 'utf8');
  assert(/redirect: 'manual'/.test(src), 'the option is set where the webhook is sent');

  globalThis.fetch = realFetch;
  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${u}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
