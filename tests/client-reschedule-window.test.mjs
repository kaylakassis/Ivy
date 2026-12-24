// A client can only move a booking to a time the business takes bookings for.
//
// Rescheduling from the client portal checked one thing about the new
// time: that its calendar date was not before today's date in UTC. So a
// client could move a session to ten minutes from now, or two years out,
// whatever the business's "minimum notice" and "how far ahead" settings
// said. And in a US evening, when UTC is already tomorrow, a move to later
// the same night was refused as "in the past".
//
//   [1] the rule, with fixed clocks: past / notice / horizon, on the
//       business's own clock
//   [2] the portal endpoint applies it: too soon, too far out, in the
//       past are refused and the booking stays where it was
//   [3] a move inside the rules still works, and a business with no
//       notice and no horizon takes any future time
//
// Run: node --import ./tests/bootstrap.mjs ./tests/client-reschedule-window.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';
import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { bookingWindowRefusal } from '../api/_lib/calendar.js';
import meBookingHandler from '../api/me/bookings/[id].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const HOST = 'www.joinivy.ai';
const req = ({ method = 'GET', cookie, query = {}, body = {} } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': '198.18.32.7', ...(cookie ? { cookie } : {}) },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const ALL_DAY = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [{ start: 0, end: 1440 }]]));

async function run() {
  await ensureSchemaApplied();

  console.log('\n[1] the rule, with fixed clocks');
  const LA = 'America/Los_Angeles';
  // 7:30pm on Tuesday 22 December in Los Angeles. In UTC it is already the 23rd.
  const eve = Date.parse('2026-12-23T03:30:00Z');
  const rule = (dateISO, startMin, extra = {}) => bookingWindowRefusal({ dateISO, startMin, tz: LA, nowMs: eve, ...extra });
  assert(rule('2026-12-22', 21 * 60) === null, 'later the same evening (9pm on the 22nd) is allowed, though UTC is already the 23rd');
  assert(rule('2026-12-22', 19 * 60)?.code === 'past', 'earlier the same evening (7pm) is in the past');
  assert(rule('2026-12-22', 19 * 60 + 30) === null && rule('2026-12-22', 19 * 60 + 29)?.code === 'past', 'the line is the real moment, to the minute');
  assert(rule('2026-12-21', 23 * 60)?.code === 'past', 'yesterday is in the past');
  // The other direction: a zone ahead of UTC. 9am on the 23rd in Auckland is 8pm on the 22nd in UTC.
  const nz = Date.parse('2026-12-22T20:00:00Z');
  assert(bookingWindowRefusal({ dateISO: '2026-12-22', startMin: 23 * 60, tz: 'Pacific/Auckland', nowMs: nz })?.code === 'past', 'a date that is still "today" in UTC but already yesterday for the business is in the past');
  assert(bookingWindowRefusal({ dateISO: '2026-12-23', startMin: 10 * 60, tz: 'Pacific/Auckland', nowMs: nz }) === null, 'an hour from now on the business\'s clock is allowed');
  let out = rule('2026-12-23', 10 * 60, { minNoticeHours: 24 });
  assert(out?.code === 'notice' && out.label === '1 day', 'tomorrow morning is inside 24 hours of notice');
  assert(rule('2026-12-23', 19 * 60 + 30, { minNoticeHours: 24 }) === null && rule('2026-12-23', 19 * 60 + 29, { minNoticeHours: 24 })?.code === 'notice', 'exactly 24 hours ahead is the first time allowed');
  assert(rule('2026-12-22', 22 * 60, { minNoticeHours: 2 }) === null && rule('2026-12-22', 21 * 60, { minNoticeHours: 2 })?.label === '2 hours', 'a 2 hour notice');
  assert(rule('2026-12-22', 20 * 60, { minNoticeHours: 1 })?.label === '1 hour' && rule('2026-12-24', 8 * 60, { minNoticeHours: 48 })?.label === '2 days', 'the wording of the notice');
  out = rule('2027-03-15', 10 * 60, { maxAdvanceDays: 60 });
  assert(out?.code === 'horizon' && out.label === '60 days', 'further out than 60 days is refused');
  assert(rule('2027-02-19', 10 * 60, { maxAdvanceDays: 60 }) === null, 'inside 60 days is allowed');
  assert(rule('2027-02-01', 10 * 60, { maxAdvanceDays: 14 })?.label === '2 weeks' && rule('2027-02-01', 10 * 60, { maxAdvanceDays: 1 })?.label === '1 day', 'the wording of the horizon');
  assert(rule('2029-01-01', 10 * 60, { maxAdvanceDays: 0 }) === null, '0 means no limit on how far ahead');
  assert(bookingWindowRefusal({ dateISO: '', startMin: 600, tz: LA, nowMs: eve })?.code === 'past' && bookingWindowRefusal({ dateISO: '2026-12-25', startMin: NaN, tz: LA, nowMs: eve })?.code === 'past', 'a time that cannot be read is refused');

  console.log('\n[2] the portal endpoint');
  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`crw-owner-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Window Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, availability, min_notice_hours, max_advance_days)
    VALUES (${wid}, 'Window Studio', ${`crw-${S}`}, 'UTC', ${JSON.stringify(ALL_DAY)}::jsonb, 24, 30)
    ON CONFLICT (workspace_id) DO UPDATE SET timezone = 'UTC', availability = ${JSON.stringify(ALL_DAY)}::jsonb, min_notice_hours = 24, max_advance_days = 30`;
  const svc = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes) VALUES (${wid}, 'Half Hour', 50, 30) RETURNING id`).rows[0].id;
  const email = `crw-client-${S}@example.com`;
  const cu = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', 'Casey', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id) VALUES (${wid}, 'Casey Client', ${email}, 'active', ${cu}) RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(cu)}`;
  // A slot `mins` from now, on the 5 minute grid, that does not cross midnight.
  const slot = (mins) => {
    let t = new Date(Math.ceil((Date.now() + mins * 60000) / 300000) * 300000);
    if (t.getUTCHours() * 60 + t.getUTCMinutes() + 30 > 1440) t = new Date(t.getTime() + 45 * 60000);
    return { date: t.toISOString().slice(0, 10), startMin: t.getUTCHours() * 60 + t.getUTCMinutes() };
  };
  const home = slot(10 * 24 * 60);
  const bk = (await sql`INSERT INTO bookings (workspace_id, service_id, client_id, client_name, client_email, date, start_min, end_min)
    VALUES (${wid}, ${svc}, ${cid}, 'Casey Client', ${email}, ${home.date}, ${home.startMin}, ${home.startMin + 30}) RETURNING id`).rows[0].id;
  const where = async () => { const r = (await sql`SELECT date::text AS date, start_min FROM bookings WHERE id = ${bk}`).rows[0]; return `${r.date} ${r.start_min}`; };
  const move = (to) => call(meBookingHandler, req({ method: 'PATCH', cookie, query: { id: bk }, body: { rescheduleTo: to } }));
  const homeAt = `${home.date} ${home.startMin}`;

  let r = await move(slot(20));
  assert(r.statusCode === 400 && /at least 1 day of notice/.test(r.body?.error || ''), `20 minutes from now is refused: too little notice (${r.statusCode} ${r.body?.error})`);
  assert((await where()) === homeAt, 'the booking stays where it was');
  r = await move(slot(23 * 60));
  assert(r.statusCode === 400 && /notice/.test(r.body?.error || ''), '23 hours from now is still too soon');
  r = await move(slot(400 * 24 * 60));
  assert(r.statusCode === 400 && /up to 30 days ahead/.test(r.body?.error || ''), `400 days out is refused: past the horizon (${r.statusCode} ${r.body?.error})`);
  assert((await where()) === homeAt, 'the booking stays where it was');
  r = await move(slot(-3 * 60));
  assert(r.statusCode === 400 && /into the past/.test(r.body?.error || ''), `three hours ago is refused as the past (${r.statusCode} ${r.body?.error})`);
  r = await move(slot(-26 * 60));
  assert(r.statusCode === 400 && /into the past/.test(r.body?.error || ''), 'yesterday is refused as the past');
  for (const m of [r.body?.error]) assert(!/[—–]/.test(m || ''), 'no em or en dash in the message');

  console.log('\n[3] moves inside the rules');
  const ok1 = slot(3 * 24 * 60);
  r = await move(ok1);
  assert(r.statusCode === 200 && (await where()) === `${ok1.date} ${ok1.startMin}`, `three days from now is accepted (${r.statusCode} ${r.body?.error || ''})`);
  const ok2 = slot(29 * 24 * 60);
  r = await move(ok2);
  assert(r.statusCode === 200 && (await where()) === `${ok2.date} ${ok2.startMin}`, '29 days from now is accepted');
  // No notice, no horizon: any future time.
  await sql`UPDATE calendar_settings SET min_notice_hours = 0, max_advance_days = 0 WHERE workspace_id = ${wid}`;
  const soon = slot(40);
  r = await move(soon);
  assert(r.statusCode === 200 && (await where()) === `${soon.date} ${soon.startMin}`, `with no minimum notice, 40 minutes from now is accepted (${r.statusCode} ${r.body?.error || ''})`);
  // (the session now starts within the hour; move the row back out so the next move is allowed)
  await sql`UPDATE bookings SET date = ${home.date}, start_min = ${home.startMin}, end_min = ${home.startMin + 30} WHERE id = ${bk}`;
  const far = slot(400 * 24 * 60);
  r = await move(far);
  assert(r.statusCode === 200 && (await where()) === `${far.date} ${far.startMin}`, 'with no horizon, 400 days out is accepted');
  await sql`UPDATE bookings SET date = ${home.date}, start_min = ${home.startMin}, end_min = ${home.startMin + 30} WHERE id = ${bk}`;
  r = await move(slot(-60));
  assert(r.statusCode === 400 && /into the past/.test(r.body?.error || ''), 'the past is refused whatever the settings');

  console.log('\n[4] source');
  const src = fs.readFileSync(new URL('../api/me/bookings/[id].js', import.meta.url), 'utf8');
  assert(/bookingWindowRefusal\(/.test(src) && !/newDate < today/.test(src), 'the endpoint uses the shared rule, not a UTC date comparison');

  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id IN (${owner}, ${cu})`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
