// A website form cannot be used to send email to strangers.
//
// A form's destination (Editor, Forms) was stored as given. `to` could be
// a list of addresses, the delivery skipped the business's daily email
// allowance, and the only limit was 5 an hour per visitor network address.
// An account holder could point a form at people who never asked and post
// to it in a loop.
//
//   [1] oneEmailAddress: a single plain address, or nothing
//   [2] saving: only one text value is kept per destination
//   [3] delivery: one valid address gets the email; a list, an array or
//       half an address falls back to the owner's own inbox
//   [4] the email to a set address counts against the daily allowance, and
//       stops when it is used up (the submission is still saved)
//   [5] a per-site limit, whoever is posting: past it nothing more is
//       emailed to the set address; submissions are saved and held
//   [6] the editor explains the rule
//
// Run: node --import ./tests/bootstrap.mjs ./tests/website-form-destination.test.mjs
import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { oneEmailAddress } from '../src/lib/oneEmail.js';
import { DEFAULT_EMAIL_CAP_PER_DAY } from '../api/_lib/usageCounters.js';
import formSubmission, { SITE_FORM_LIMITS } from '../api/website/form-submission.js';
import websiteApi from '../api/website/index.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

const sent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes('resend.com')) {
    try { sent.push(JSON.parse(init.body)); } catch { /* ignore */ }
  }
  return { ok: true, status: 200, json: async () => ({ id: 'mock' }), text: async () => '{}' };
};
const recipients = () => sent.flatMap((m) => (Array.isArray(m.to) ? m.to : [m.to])).map((x) => String(x).toLowerCase());
const formMails = () => sent.filter((m) => /submission/.test(m.subject || ''));

const mockRes = () => ({ statusCode: 200, body: null, headers: {},
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; },
  setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; } });
let ipN = 0;
// Every submission comes from a different network address, the way a
// sender who wants to get past the per-visitor limit would post.
const submit = async (handle, formId, payload) => {
  ipN++;
  const res = mockRes();
  await formSubmission({ method: 'POST', url: '/api/website/form-submission', query: {}, body: JSON.stringify({ handle, formId, payload }),
    headers: { 'content-type': 'application/json', host: 'localhost:3000', 'x-forwarded-for': `203.${Math.floor(ipN / 250) % 250}.${ipN % 250}.7` } }, res);
  return res;
};

async function main() {
  await ensureSchemaApplied();

  console.log('\n[1] oneEmailAddress');
  assert(oneEmailAddress(' Leads@Example.com ') === 'leads@example.com', 'one address, trimmed and lowercased');
  assert(oneEmailAddress('first.last+tag@sub.example.co.uk') === 'first.last+tag@sub.example.co.uk', 'dots, plus and subdomains are fine');
  for (const bad of ['a@example.com, b@example.com', 'a@example.com;b@example.com', 'a@example.com b@example.com', 'Name <a@example.com>', '"a"@example.com',
    'a@example', 'a@', '@example.com', 'a@@example.com', 'a@example.com,example.org', '', '   ', null, undefined, 7, ['a@example.com'], { to: 'a@example.com' }, `${'a'.repeat(250)}@example.com`]) {
    assert(oneEmailAddress(bad) === null, `not one address: ${JSON.stringify(bad)?.slice(0, 50)}`);
  }

  const ownerEmail = `wfd-owner-${S}@example.com`;
  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${ownerEmail}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0];
  const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${owner.id}, 'Forms Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0];
  const handle = `wfd-${S}`;
  const site = (await sql`INSERT INTO websites (workspace_id, handle, business_name, published_at) VALUES (${ws.id}, ${handle}, 'Forms Studio', NOW()) RETURNING id`).rows[0];
  const cookie = `ivy_session=${signSession(owner.id)}`;
  const save = async (formDestinations) => {
    const res = mockRes();
    await websiteApi({ method: 'PUT', url: '/api/website', query: {}, body: { formDestinations },
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie, 'x-forwarded-for': '198.51.100.9' } }, res);
    return res;
  };
  const stored = async () => (await sql`SELECT form_destinations FROM websites WHERE id = ${site.id}`).rows[0].form_destinations;
  const setRaw = (dests) => sql`UPDATE websites SET form_destinations = ${JSON.stringify(dests)}::jsonb WHERE id = ${site.id}`;
  const victims = [`wfd-victim1-${S}@example.org`, `wfd-victim2-${S}@example.org`];
  const leads = `wfd-leads-${S}@example.com`;

  console.log('\n[2] saving');
  let res = await save([
    { formId: 'contact', type: 'email', config: { to: victims } },
    { formId: 'newsletter', type: 'email', config: { to: ` ${leads} `, cc: victims[0], bcc: victims, extra: { a: 1 } } },
    { formId: 'other', type: 'webhook', config: { url: 'https://hooks.example.com/x', to: victims[0], headers: { a: 'b' } } },
    { formId: 'typing', type: 'email', config: { to: 'lea' } },
  ]);
  assert(res.statusCode === 200, `saved (${res.statusCode} ${JSON.stringify(res.body)?.slice(0, 80)})`);
  let d = await stored();
  assert(d.length === 4, 'all four destinations kept');
  assert(d[0].config.to === '' && Object.keys(d[0].config).join() === 'to', 'a list of addresses is not stored');
  assert(d[1].config.to === ` ${leads} ` && Object.keys(d[1].config).join() === 'to', 'an email destination keeps its one address and nothing else (no cc, bcc or extras)');
  assert(d[2].config.url === 'https://hooks.example.com/x' && Object.keys(d[2].config).join() === 'url', 'another-app destination keeps its address and nothing else');
  assert(d[3].config.to === 'lea', 'half-typed text is kept as typed (the editor saves as you type)');
  assert(!JSON.stringify(d).includes('example.org'), 'none of the extra addresses were stored anywhere');

  console.log('\n[3] delivery');
  // What an older save could have left behind, written straight to the row.
  const run = async (to, label) => {
    await setRaw([{ formId: 'contact', type: 'email', config: { to } }]);
    sent.length = 0;
    const r = await submit(handle, 'contact', { name: 'Vera Visitor', message: label });
    return r;
  };
  res = await run(victims, 'array');
  assert(res.statusCode === 200 && !recipients().some((x) => x.endsWith('example.org')), `an array of addresses is not mailed (${JSON.stringify(recipients())})`);
  assert(recipients().includes(ownerEmail) && res.body.delivered === true, 'it goes to the owner\'s own inbox instead');
  res = await run(victims.join(', '), 'list');
  assert(!recipients().some((x) => x.endsWith('example.org')) && recipients().includes(ownerEmail), 'a comma separated list is not mailed either');
  res = await run('lea', 'partial');
  assert(recipients().join() === ownerEmail, 'half an address: the owner\'s own inbox');
  res = await run(` ${leads.toUpperCase()} `, 'one');
  assert(recipients().join() === leads && res.body.delivered === true, `one valid address gets the email, cleaned (${JSON.stringify(recipients())})`);
  assert(formMails().length === 1 && /Vera Visitor/.test(formMails()[0].html), 'with the submitted fields');

  console.log('\n[4] the daily email allowance');
  const today = new Date().toISOString().slice(0, 10);
  const count = async () => (await sql`SELECT count FROM daily_usage_counters WHERE workspace_id = ${ws.id} AND counter_key = 'email' AND day = ${today}::date`).rows[0]?.count ?? 0;
  const before = await count();
  res = await run(leads, 'counted');
  assert((await count()) === before + 1, `an email to a set address is counted (${before} to ${await count()})`);
  await sql`INSERT INTO daily_usage_counters (workspace_id, counter_key, day, count) VALUES (${ws.id}, 'email', ${today}::date, ${DEFAULT_EMAIL_CAP_PER_DAY})
            ON CONFLICT (workspace_id, counter_key, day) DO UPDATE SET count = ${DEFAULT_EMAIL_CAP_PER_DAY}`;
  res = await run(leads, 'over the allowance');
  assert(res.statusCode === 200 && res.body.delivered === false && formMails().length === 0, 'allowance used up: nothing more is emailed');
  const row = (await sql`SELECT delivered, delivery_err, payload FROM website_form_submissions WHERE website_id = ${site.id} ORDER BY submitted_at DESC LIMIT 1`).rows[0];
  assert(row.delivered === false && /Daily email limit/.test(row.delivery_err || '') && row.payload.message === 'over the allowance', `the submission is saved with the reason (${row.delivery_err})`);
  assert(!/[—–]/.test(row.delivery_err), 'no em or en dash in the reason');
  await sql`DELETE FROM daily_usage_counters WHERE workspace_id = ${ws.id}`;

  console.log('\n[5] a per-site limit');
  assert(SITE_FORM_LIMITS.perHour === 60 && SITE_FORM_LIMITS.perDay === 300, 'limits: 60 an hour, 300 a day per site');
  const hourKey = `form:site:${site.id}`;
  const used = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${hourKey}`).rows[0].n;
  assert(used === 6, `all six submissions so far were counted against the site (${used})`);
  await sql.query(`INSERT INTO rate_limits (key, attempted_at) SELECT $1, NOW() FROM generate_series(1, $2::int)`, [hourKey, SITE_FORM_LIMITS.perHour - used - 1]);
  await setRaw([{ formId: 'contact', type: 'email', config: { to: leads } }]);
  sent.length = 0;
  res = await submit(handle, 'contact', { name: 'Last One', message: 'in' });
  assert(res.statusCode === 200 && formMails().length === 1, 'the 60th this hour still goes through');
  const stored60 = (await sql`SELECT COUNT(*)::int AS n FROM website_form_submissions WHERE website_id = ${site.id}`).rows[0].n;
  sent.length = 0;
  // Past the limit the form no longer turns everyone away (a dozen
  // addresses could close it to real visitors that way). What the limit
  // protects is unchanged: nothing more is emailed to the address set in
  // the editor, and no automatic reply goes out. The submission is saved
  // and reaches the owner's own account email in a summary.
  res = await submit(handle, 'contact', { name: 'One Too Many', email: `wfd-stranger-${S}@example.com`, message: 'out' });
  assert(res.statusCode === 200 && res.body.received === true && res.body.delivered === false, `the next one is accepted but held, from a brand new network address (${res.statusCode})`);
  assert(!recipients().includes(leads) && !recipients().includes(`wfd-stranger-${S}@example.com`), 'and sends nothing to the address set in the editor, or to the address typed into the form');
  assert(formMails().length === 1 && /held form submission/.test(formMails()[0].subject) && recipients().every((to) => to === ownerEmail), 'only a summary to the owner\'s own account email');
  const heldRow = (await sql`SELECT delivered, delivery_err FROM website_form_submissions WHERE website_id = ${site.id} ORDER BY submitted_at DESC LIMIT 1`).rows[0];
  assert((await sql`SELECT COUNT(*)::int AS n FROM website_form_submissions WHERE website_id = ${site.id}`).rows[0].n === stored60 + 1 && /^Held/.test(heldRow.delivery_err || ''), 'and it is saved, marked as held');
  sent.length = 0;
  res = await submit(handle, 'contact', { name: 'Two Too Many', message: 'out' });
  assert(res.statusCode === 200 && sent.length === 0, 'the one after that is held too and sends nothing at all (one summary an hour)');
  // Another site is not affected.
  const owner2 = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`wfd-owner2-${S}@example.com`}, 'x', 'Owner Two', NOW()) RETURNING id`).rows[0];
  const ws2 = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end) VALUES (${owner2.id}, 'Other', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0];
  await sql`INSERT INTO websites (workspace_id, handle, business_name, published_at) VALUES (${ws2.id}, ${`wfd2-${S}`}, 'Other Studio', NOW())`;
  res = await submit(`wfd2-${S}`, 'contact', { name: 'Someone', message: 'hello' });
  assert(res.statusCode === 200 && res.body.delivered === true, 'another business\'s site still takes submissions');
  // The day limit on its own.
  await sql`DELETE FROM rate_limits WHERE key = ${hourKey}`;
  await sql.query(`INSERT INTO rate_limits (key, attempted_at) SELECT $1, NOW() - INTERVAL '2 hours' FROM generate_series(1, $2::int)`, [`form:site-day:${site.id}`, SITE_FORM_LIMITS.perDay]);
  sent.length = 0;
  res = await submit(handle, 'contact', { name: 'Late', message: 'day limit' });
  assert(res.statusCode === 200 && res.body.delivered === false && !recipients().includes(leads), 'the day limit holds submissions the same way, once the hour has cleared');

  console.log('\n[6] the editor');
  const panel = fs.readFileSync(new URL('../src/features/website/AdvancedPanel.jsx', import.meta.url), 'utf8');
  assert(/oneEmailAddress\(d\.config\?\.to/.test(panel) && /Enter one full email address\. Until then this form goes to your account email\./.test(panel), 'the editor says when an address will not be used');
  const src = fs.readFileSync(new URL('../api/website/form-submission.js', import.meta.url), 'utf8');
  assert(!/to: dest\.config\.to/.test(src), 'delivery never mails the stored value as it is');

  await sql`DELETE FROM rate_limits WHERE key LIKE ${`form:site%${site.id}`}`;
  await sql`DELETE FROM workspaces WHERE id IN (${ws.id}, ${ws2.id})`;
  await sql`DELETE FROM users WHERE id IN (${owner.id}, ${owner2.id})`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
