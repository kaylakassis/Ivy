// A business's public pages cannot be switched off, or filled, by a few
// addresses.
//
// Each business used to share one counter across all its visitors (booking
// page reads, bookings, website form submissions). Three or four addresses
// could use it up and every real visitor got "too many attempts". And a
// booking needed no person check at all.
//
//   [1] booking page reads: the shared number never refuses a new visitor;
//       past it only a network that keeps re-reading the page is slowed
//   [2] bookings: the same, and the owner is told once
//   [3] website form: past the site's number nobody is refused; the
//       submission is saved, nothing is sent for it on its own, and the
//       owner gets the held ones together in one summary email
//   [4] the person check on bookings: a filled hidden field or a bad token
//       is refused; no token at all still books (old app builds, pages
//       already open) but on a small allowance; signed in or with a good
//       token the normal allowance applies
//   [5] addresses of one IPv6 connection share one allowance
//   [6] a cap on bookings made in one typed email's name
//   [7] a last ceiling for a flood from very many addresses
//
// Run: node --import ./tests/bootstrap.mjs ./tests/public-page-shared-limits.test.mjs
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { issueFormToken, HONEYPOT_FIELD } from '../api/_lib/humanCheck.js';
import slugHandler, * as bookingPage from '../api/calendar/public/[slug].js';
import formSubmission, { SITE_FORM_LIMITS } from '../api/website/form-submission.js';
import { outbound } from './_lib/outbound.mjs';

// Not exported before the fix: read off the module so the file still loads.
const BOOKING_LIMITS = bookingPage.BOOKING_LIMITS || {};

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const background = [];
globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: (p) => { background.push(p); } }) };
async function drain() { while (background.length) await background.shift(); await settle(50); }

const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const HOST = 'www.joinivy.ai';
// A fresh address range per run, so earlier runs' counters do not matter.
const A = 11 + Math.floor(Math.random() * 200), B = 1 + Math.floor(Math.random() * 250);
let ipN = 0;
const freshIp = () => { ipN += 1; return `${A}.${B}.${Math.floor(ipN / 250)}.${(ipN % 250) + 1}`; };
function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
  };
}
const req = ({ method = 'GET', body = {}, query = {}, ip, cookie, app = false } = {}) => ({
  method, url: '/t', query, body,
  headers: {
    'content-type': 'application/json', host: HOST,
    ...(app ? { origin: 'capacitor://localhost', 'x-client-platform': 'ios' } : { origin: `https://${HOST}` }),
    'x-forwarded-for': ip || freshIp(), 'user-agent': 'Mozilla/5.0 Test',
    ...(cookie ? { cookie } : {}),
  },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const seed = (key, n, ago = '1 minute') => sql.query(
  `INSERT INTO rate_limits (key, attempted_at) SELECT $1, NOW() - $3::interval FROM generate_series(1, $2::int)`, [key, n, ago]);
const ALL_DAY = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [{ start: 0, end: 1440 }]])));

async function mkBiz(label) {
  const email = `psl-${label}-${S}@example.com`;
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${`${label} Owner`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const slug = `psl-${label}-${S}`;
  await sql.query(
    `INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, slot_minutes, min_notice_hours, max_advance_days, availability)
     VALUES ($1, $2, $3, 'UTC', 30, 0, 365, $4::jsonb)
     ON CONFLICT (workspace_id) DO UPDATE SET slug = $3, biz_name = $2, timezone = 'UTC', slot_minutes = 30, min_notice_hours = 0, max_advance_days = 365, availability = $4::jsonb`,
    [wid, `${label} Studio`, slug, ALL_DAY]);
  const svc = (await sql`INSERT INTO services (workspace_id, name, duration_minutes, capacity, price, location_type)
    VALUES (${wid}, 'Session', 30, 1, 50, 'in_person') RETURNING id`).rows[0].id;
  return { uid, wid, slug, svc, email };
}
// Every booking gets its own free slot.
let slotN = 0;
function nextSlot() {
  const n = slotN++;
  const d = new Date(Date.now() + (3 + Math.floor(n / 40)) * 86400e3).toISOString().slice(0, 10);
  return { date: d, startMin: (n % 40) * 30, endMin: (n % 40) * 30 + 30 };
}
let who = 0;
const book = (biz, over = {}, r = {}) => call(slugHandler, req({
  method: 'POST', query: { slug: biz.slug }, ...r,
  body: { serviceId: biz.svc, ...nextSlot(), clientName: 'Vera Visitor', clientEmail: `psl-v${++who}-${S}@example.com`, ...over },
}));

async function main() {
  await ensureSchemaApplied();
  const biz = await mkBiz('a');
  const other = await mkBiz('b');
  let r;

  console.log('\n[1] booking page reads: the shared number never refuses a new visitor');
  await seed(`bookget:slug:${biz.slug}`, 240);
  r = await call(slugHandler, req({ query: { slug: biz.slug } }));
  assert(r.statusCode === 200 && !!r.body?.calendar, `a new visitor still gets the page after 240 reads in ten minutes (${r.statusCode})`);
  const scraper = freshIp();
  let codes = [];
  for (let i = 0; i < 21; i++) codes.push((await call(slugHandler, req({ query: { slug: biz.slug }, ip: scraper }))).statusCode);
  assert(codes.slice(0, 20).every((c) => c === 200) && codes[20] === 429, `one network re-reading the busy page is slowed after 20 (${codes.filter((c) => c === 200).length} served, then ${codes[20]})`);
  r = await call(slugHandler, req({ query: { slug: biz.slug } }));
  assert(r.statusCode === 200, 'and everyone else is still served');
  r = await call(slugHandler, req({ query: { slug: other.slug }, ip: scraper }));
  assert(r.statusCode === 200, 'the slowed network can still open another business');

  console.log('\n[2] bookings: the shared number never refuses a new visitor');
  await seed(`book:slug:${biz.slug}`, 30);
  r = await book(biz);
  assert(r.statusCode === 201, `a new visitor can still book after 30 attempts this hour (${r.statusCode}: ${r.body?.error || 'ok'})`);
  await drain();
  const note = (await sql`SELECT title, body FROM notifications WHERE user_id = ${biz.uid} AND tag = 'booking-page-busy'`).rows;
  assert(note.length === 1 && /unusually busy/.test(note[0].title), 'the owner is told the page is unusually busy');
  assert(note.length === 1 && !/[–—]/.test(note[0].title + note[0].body), 'in plain words, no long dashes');
  const flood = freshIp();
  codes = [];
  for (let i = 0; i < 4; i++) codes.push((await book(biz, {}, { ip: flood })).statusCode);
  assert(codes.slice(0, 3).every((c) => c === 201) && codes[3] === 429, `one network gets three more bookings at the busy business, then waits (${codes.join(', ')})`);
  r = await book(biz);
  assert(r.statusCode === 201, 'and a different visitor still books');
  r = await book(other, {}, { ip: flood });
  assert(r.statusCode === 201, 'the limited network can still book at another business');
  await drain();
  assert((await sql`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = ${biz.uid} AND tag = 'booking-page-busy'`).rows[0].n === 1, 'the owner is told once, not once per booking');

  console.log('\n[3] website form: past the site number nobody is refused, nothing is sent one by one');
  const handle = `psl-site-${S}`;
  const site = (await sql`INSERT INTO websites (workspace_id, handle, business_name, published_at) VALUES (${biz.wid}, ${handle}, 'A Studio', NOW()) RETURNING id`).rows[0];
  const submit = (payload, ip) => call(formSubmission, req({ method: 'POST', ip, body: { handle, formId: 'contact', payload } }));
  const mailsTo = (addr) => outbound.emails.filter((m) => [].concat(m.to).map((x) => String(x).toLowerCase()).includes(addr.toLowerCase()));
  const ownerFormMails = () => mailsTo(biz.email).filter((m) => /submission/.test(m.subject));
  r = await submit({ name: 'Early Bird', email: `psl-early-${S}@example.com`, message: 'before the rush' });
  await drain();
  assert(r.statusCode === 200 && r.body.delivered === true && ownerFormMails().length === 1, 'a normal submission is emailed to the owner as before');
  await seed(`form:site:${site.id}`, 60);
  const ownerMailsBefore = ownerFormMails().length;
  const strangers = `psl-stranger-${S}@example.com`;
  r = await submit({ name: 'Real Person', email: strangers, message: 'please call me about a booking' });
  await drain();
  assert(r.statusCode === 200 && r.body.received === true, `the 61st this hour is accepted, from a brand new address (${r.statusCode})`);
  assert(r.body?.delivered === false, 'and is reported as not delivered on its own');
  const stored = (await sql`SELECT delivered, delivery_err FROM website_form_submissions WHERE website_id = ${site.id} AND payload->>'email' = ${strangers}`).rows[0];
  assert(!!stored && /Held/.test(stored.delivery_err || ''), `it is saved with the reason (${stored?.delivery_err})`);
  assert(mailsTo(strangers).length === 0, 'no automatic reply goes to the address that was typed');
  assert((await sql`SELECT COUNT(*)::int AS n FROM clients WHERE workspace_id = ${biz.wid} AND LOWER(email) = ${strangers}`).rows[0].n === 0, 'and no lead is added to the client list');
  const summary = ownerFormMails().slice(ownerMailsBefore);
  assert(summary.length === 1 && /held form submission/.test(summary[0].subject) && /please call me about a booking/.test(summary[0].html), 'the owner gets it in one summary email, with what was written');
  assert(summary.length === 1 && !/[–—]/.test(summary[0].subject + summary[0].html.replace(/<[^>]+>/g, ' ')), 'the summary has no long dashes');
  const sameNet = freshIp();
  r = await submit({ name: 'One', email: `psl-one-${S}@example.com`, message: 'first' }, sameNet);
  const r2 = await submit({ name: 'Two', email: `psl-two-${S}@example.com`, message: 'second' }, sameNet);
  await drain();
  assert(r.statusCode === 200 && r2.statusCode === 429, `while it is busy one network gets one submission an hour (${r.statusCode}, ${r2.statusCode})`);
  assert(ownerFormMails().length === ownerMailsBefore + 1, 'held submissions do not email the owner one by one');
  // An hour later the next summary carries what was held since.
  await sql`UPDATE cooldowns SET until = NOW() - INTERVAL '1 second' WHERE key = ${`form:held-summary:${site.id}`}`;
  await sql`DELETE FROM rate_limits WHERE key LIKE ${`form:site%${site.id}`}`;
  r = await submit({ name: 'Calm Again', email: `psl-calm-${S}@example.com`, message: 'after the rush' });
  await drain();
  assert(r.statusCode === 200 && r.body.delivered === true, 'when it calms down submissions are delivered again');
  const later = ownerFormMails().slice(ownerMailsBefore + 1);
  assert(later.some((m) => /held form submission/.test(m.subject) && /first/.test(m.html)), 'and the ones still waiting go out in a summary');
  assert((await sql`SELECT COUNT(*)::int AS n FROM website_form_submissions WHERE website_id = ${site.id} AND delivery_err LIKE 'Held%Waiting%'`).rows[0].n === 0, 'nothing is left waiting');

  console.log('\n[4] the person check on bookings');
  process.env.SIGNUP_HUMAN_CHECK = 'on';
  const good = () => issueFormToken(Date.now() - 5000);
  const before4 = (await sql`SELECT COUNT(*)::int AS n FROM bookings WHERE workspace_id = ${other.wid}`).rows[0].n;
  r = await book(other, { formToken: good(), [HONEYPOT_FIELD]: 'I am a script' });
  assert(r.statusCode === 400, `a filled hidden field is refused (${r.statusCode})`);
  r = await book(other, { formToken: `${Date.now() - 5000}.${'0'.repeat(32)}` });
  assert(r.statusCode === 400, `a made-up token is refused (${r.statusCode})`);
  r = await book(other, { formToken: issueFormToken(Date.now()) });
  assert(r.statusCode === 400 && r.body?.details?.code === 'human_check_fast', `a booking sent the instant the page opened is refused (${r.statusCode})`);
  assert((await sql`SELECT COUNT(*)::int AS n FROM bookings WHERE workspace_id = ${other.wid}`).rows[0].n === before4, 'none of those made a booking');
  const person = freshIp();
  codes = [];
  for (let i = 0; i < 5; i++) codes.push((await book(other, { formToken: good() }, { ip: person })).statusCode);
  assert(codes.every((c) => c === 201), `a visitor whose page sent the check books as usual (${codes.join(', ')})`);
  // An app build already on a phone, or a page left open: no token.
  const oldApp = freshIp();
  codes = [];
  for (let i = 0; i < 4; i++) codes.push((await book(other, {}, { ip: oldApp, app: true })).statusCode);
  assert(codes[0] === 201, `an older app build that cannot send the check still books (${codes[0]})`);
  assert(codes.slice(0, 3).every((c) => c === 201) && codes[3] === 429, `but on a small allowance: three an hour for a caller nothing is known about (${codes.join(', ')})`);
  const openPage = freshIp();
  r = await book(other, {}, { ip: openPage });
  assert(r.statusCode === 201, `a page that was already open in a browser still books (${r.statusCode})`);
  // Signed in: known, so the normal allowance.
  const member = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`psl-member-${S}@example.com`}, 'x', 'Mem Ber', NOW()) RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(member)}`;
  const memberIp = freshIp();
  codes = [];
  for (let i = 0; i < 5; i++) codes.push((await book(other, {}, { ip: memberIp, cookie, app: true })).statusCode);
  assert(codes.every((c) => c === 201), `someone signed in on an older app build is not held to three (${codes.join(', ')})`);

  console.log('\n[5] addresses of one IPv6 connection share one allowance');
  const v6 = `2001:db8:${(A * 250 + B).toString(16)}:${Math.floor(Math.random() * 65000).toString(16)}`;
  codes = [];
  for (let i = 0; i < 4; i++) codes.push((await book(other, {}, { ip: `${v6}::${(i + 1).toString(16)}`, app: true })).statusCode);
  assert(codes.slice(0, 3).every((c) => c === 201) && codes[3] === 429, `a fourth booking from another address of the same /64 waits (${codes.join(', ')})`);
  process.env.SIGNUP_HUMAN_CHECK = 'off';

  console.log('\n[6] bookings in one typed email address\'s name');
  const target = `psl-target-${S}@example.com`;
  const key = crypto.createHash('sha256').update(target).digest('hex').slice(0, 32);
  r = await book(other, { clientEmail: target });
  assert(r.statusCode === 201, 'a booking in an address\'s name goes through');
  await seed(`book:to:${key}`, 9);
  r = await book(other, { clientEmail: target });
  assert(r.statusCode === 429, `after ten in an hour, from any number of addresses, the next one waits (${r.statusCode})`);
  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${target}, 'x', 'Tar Get', NOW()) RETURNING id`).rows[0].id;
  r = await book(other, { clientEmail: target }, { cookie: `ivy_session=${signSession(owner)}` });
  assert(r.statusCode === 201, `the person themselves, signed in, is not held by it (${r.statusCode})`);
  await drain();

  console.log('\n[7] a flood from very many addresses still has a ceiling');
  assert(BOOKING_LIMITS.floodAt >= 4 * BOOKING_LIMITS.busyAt && SITE_FORM_LIMITS.heldPerDay >= 6 * SITE_FORM_LIMITS.perDay, 'the ceilings sit far above the "busy" numbers');
  await seed(`book:flood:${biz.slug}`, BOOKING_LIMITS.floodAt);
  r = await book(biz);
  assert(r.statusCode === 429, `120 bookings in an hour at a busy page: a visitor who is not signed in waits (${r.statusCode})`);
  r = await book(biz, {}, { cookie });
  assert(r.statusCode === 201, `a signed-in client still books (${r.statusCode})`);
  r = await book(other);
  assert(r.statusCode === 201, 'another business is not affected');
  await seed(`form:site:${site.id}`, 60);
  await seed(`form:flood:${site.id}`, SITE_FORM_LIMITS.heldPerDay);
  const storedBefore = (await sql`SELECT COUNT(*)::int AS n FROM website_form_submissions WHERE website_id = ${site.id}`).rows[0].n;
  r = await submit({ name: 'Flood', email: `psl-flood-${S}@example.com`, message: 'x' });
  assert(r.statusCode === 429 && (await sql`SELECT COUNT(*)::int AS n FROM website_form_submissions WHERE website_id = ${site.id}`).rows[0].n === storedBefore, `2000 held submissions in a day: no more are saved (${r.statusCode})`);
  await drain();

  await sql`DELETE FROM rate_limits WHERE key LIKE ${`%${biz.slug}%`} OR key LIKE ${`%${other.slug}%`} OR key LIKE ${`%${site.id}%`} OR key LIKE ${`book:to%${key}`}`;
  await sql`DELETE FROM cooldowns WHERE key LIKE ${`%${biz.wid}%`} OR key LIKE ${`%${site.id}%`}`;
  await sql`DELETE FROM workspaces WHERE id IN (${biz.wid}, ${other.wid})`;
  await sql`DELETE FROM users WHERE email LIKE ${`psl-%-${S}@example.com`}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); console.log(`\nFAIL: ${pass} passed, ${fail + 1} failed`); process.exit(1); });
