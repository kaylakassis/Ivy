// Two holes in what a client can do to their own booking from the portal.
//
//   [1] "Cancel this visit" of a repeating booking took any date at all: a
//       visit that had already happened could be marked cancelled after the
//       fact, a date the series never had was stored, and every call (even
//       the same date again) put another "client cancelled" note in the
//       business's inbox. Now: only a visit the series has, that has not
//       started; a repeat of the same request changes nothing.
//   [2] A late cancel keeps the deposit. But moving the session was only
//       stopped inside the cancellation window when the service also had a
//       late-cancel FEE. With a deposit and no fee, a client inside the
//       window moved the session a week out and then cancelled, and got the
//       deposit back. Now the window applies to a move whenever a deposit
//       is held.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/portal-occurrence-cancel.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import meBooking from '../api/me/bookings/[id].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const HOST = 'www.joinivy.ai';
const req = ({ method = 'GET', cookie, query = {}, body = {} } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': '198.18.44.9', ...(cookie ? { cookie } : {}) },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const ALL_DAY = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [{ start: 0, end: 1440 }]]));
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
// A slot `mins` from now, on the 5 minute grid, that does not cross midnight.
const slot = (mins) => {
  let t = new Date(Math.ceil((Date.now() + mins * 60000) / 300000) * 300000);
  if (t.getUTCHours() * 60 + t.getUTCMinutes() + 30 > 1440) t = new Date(t.getTime() + 45 * 60000);
  return { date: t.toISOString().slice(0, 10), startMin: t.getUTCHours() * 60 + t.getUTCMinutes() };
};

async function run() {
  await ensureSchemaApplied();

  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`poc-owner-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Series Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, availability, min_notice_hours, max_advance_days)
    VALUES (${wid}, 'Series Studio', ${`poc-${S}`}, 'UTC', ${JSON.stringify(ALL_DAY)}::jsonb, 0, 60)
    ON CONFLICT (workspace_id) DO UPDATE SET timezone = 'UTC', availability = ${JSON.stringify(ALL_DAY)}::jsonb, min_notice_hours = 0, max_advance_days = 60`;
  // A deposit service: 24 hour cancellation window, NO late-cancel fee.
  const svc = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, cancellation_fee_amount, cancellation_window_hours)
    VALUES (${wid}, 'Deposit Session', 100, 30, 0, 24) RETURNING id`).rows[0].id;
  const email = `poc-client-${S}@example.com`;
  const cu = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', 'Casey', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id) VALUES (${wid}, 'Casey Client', ${email}, 'active', ${cu}) RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(cu)}`;
  const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
  const notes = async () => (await sql`
    SELECT COUNT(*)::int AS n FROM messages m JOIN message_threads t ON t.id = m.thread_id
     WHERE t.workspace_id = ${wid} AND t.client_id = ${cid} AND m.kind = 'cancellation'`).rows[0].n;

  console.log('\n[1] cancelling one visit of a repeating booking');
  // Weekly, started two weeks ago: visits on day -14, -7, 0, +7, +14...
  const series = (await sql`INSERT INTO bookings (workspace_id, client_id, client_name, client_email, date, start_min, end_min, recurrence_rule)
    VALUES (${wid}, ${cid}, 'Casey Client', ${email}, ${day(-14)}::date, 600, 630, 'weekly') RETURNING id`).rows[0].id;
  const skip = (id, date) => call(meBooking, req({ method: 'PATCH', cookie, query: { id }, body: { cancelOccurrence: date } }));
  const skipped = async (id) => ((await sql`SELECT cancelled_occurrences FROM bookings WHERE id = ${id}`).rows[0].cancelled_occurrences || []).map(iso);

  let r = await skip(series, day(-7));
  assert(r.statusCode === 400 && !(await skipped(series)).includes(day(-7)), `last week's visit cannot be cancelled after the fact (got ${r.statusCode})`);
  r = await skip(series, day(-14));
  assert(r.statusCode === 400 && (await skipped(series)).length === 0, `nor the first one (got ${r.statusCode})`);
  r = await skip(series, day(10));
  assert(r.statusCode === 400 && (await skipped(series)).length === 0, `a date the series has no visit on is refused (got ${r.statusCode})`);
  r = await skip(series, day(-21));
  assert(r.statusCode === 400 && (await skipped(series)).length === 0, `so is a date before it began (got ${r.statusCode})`);
  assert(await notes() === 0, `none of that told the business a visit was cancelled (notes: ${await notes()})`);
  for (const m of [r.body?.error]) assert(typeof m === 'string' && !/[\u2013\u2014]/.test(m), 'the refusal is a plain sentence');

  r = await skip(series, day(7));
  assert(r.statusCode === 200 && (await skipped(series)).join() === day(7) && (r.body?.booking?.cancelledOccurrences || []).includes(day(7)), `next week's visit can be cancelled (got ${r.statusCode})`);
  assert(await notes() === 1, 'and the business gets one note');
  r = await skip(series, day(7));
  assert(r.statusCode === 200 && (await skipped(series)).join() === day(7) && (r.body?.booking?.cancelledOccurrences || []).includes(day(7)), `asking again is fine and changes nothing (got ${r.statusCode})`);
  assert(await notes() === 1, `and sends no second note (notes: ${await notes()})`);
  r = await skip(series, day(14));
  assert(r.statusCode === 200 && (await skipped(series)).length === 2 && await notes() === 2, 'another upcoming visit can be cancelled too');
  // A series that ends: nothing after its last day.
  await sql`UPDATE bookings SET recurrence_until = ${day(21)}::date WHERE id = ${series}`;
  r = await skip(series, day(28));
  assert(r.statusCode === 400 && (await skipped(series)).length === 2, `a date after the series ends is refused (got ${r.statusCode})`);
  // A cancelled booking has no visits left to cancel.
  await sql`UPDATE bookings SET cancelled_at = NOW() WHERE id = ${series}`;
  r = await skip(series, day(21));
  assert(r.statusCode === 400 && (await skipped(series)).length === 2 && await notes() === 2, `nothing can be cancelled on a booking that is already cancelled (got ${r.statusCode})`);

  console.log('\n[2] moving a session that has a deposit');
  const book = async (at, cols = {}) => {
    const id = (await sql`INSERT INTO bookings (workspace_id, service_id, client_id, client_name, client_email, date, start_min, end_min)
      VALUES (${wid}, ${svc}, ${cid}, 'Casey Client', ${email}, ${at.date}, ${at.startMin}, ${at.startMin + 30}) RETURNING id`).rows[0].id;
    for (const [k, v] of Object.entries(cols)) await sql.query(`UPDATE bookings SET ${k} = $1 WHERE id = $2`, [v, id]);
    return id;
  };
  const where = async (id) => { const x = (await sql`SELECT date::text AS date, start_min FROM bookings WHERE id = ${id}`).rows[0]; return `${x.date} ${x.start_min}`; };
  const move = (id, to) => call(meBooking, req({ method: 'PATCH', cookie, query: { id }, body: { rescheduleTo: to } }));
  const paid = { deposit_required: 25, deposit_paid: 25, deposit_paid_at: new Date().toISOString() };

  // Ten hours away: inside the 24 hour window.
  const soon = slot(10 * 60);
  const late = await book(soon, paid);
  r = await move(late, slot(6 * 24 * 60));
  assert(r.statusCode === 400 && (await where(late)) === `${soon.date} ${soon.startMin}`, `inside the window, a session with a deposit cannot be moved out of it (got ${r.statusCode})`);
  assert(/24-hour cancellation window/.test(r.body?.error || '') && !/[\u2013\u2014]/.test(r.body?.error || ''), `and the client is told why ("${r.body?.error}")`);
  // Three days away: outside the window, moving is still free.
  const later = slot(3 * 24 * 60 + 90);
  const early = await book(later, paid);
  const target = slot(8 * 24 * 60);
  r = await move(early, target);
  assert(r.statusCode === 200 && (await where(early)) === `${target.date} ${target.startMin}`, `outside the window it can still be moved (got ${r.statusCode} ${r.body?.error || ''})`);
  // No deposit and no fee: nothing is at stake, so a late move stays allowed.
  const soon2 = slot(11 * 60);
  const plain = await book(soon2);
  const target2 = slot(9 * 24 * 60);
  r = await move(plain, target2);
  assert(r.statusCode === 200 && (await where(plain)) === `${target2.date} ${target2.startMin}`, `with no deposit, a late move works as before (got ${r.statusCode} ${r.body?.error || ''})`);
  // A deposit that was already refunded is not held any more.
  const soon3 = slot(12 * 60);
  const refunded = await book(soon3, { ...paid, deposit_refunded_amount: 25 });
  const target3 = slot(10 * 24 * 60);
  r = await move(refunded, target3);
  assert(r.statusCode === 200 && (await where(refunded)) === `${target3.date} ${target3.startMin}`, `a deposit already refunded does not hold the session in place (got ${r.statusCode} ${r.body?.error || ''})`);
  // The business set no window at all: a deposit alone does not block a move.
  const svcOpen = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, cancellation_fee_amount, cancellation_window_hours)
    VALUES (${wid}, 'No Window', 100, 30, 0, 0) RETURNING id`).rows[0].id;
  const soon4 = slot(13 * 60);
  const open = await book(soon4, paid);
  await sql`UPDATE bookings SET service_id = ${svcOpen} WHERE id = ${open}`;
  const target4 = slot(11 * 24 * 60);
  r = await move(open, target4);
  assert(r.statusCode === 200 && (await where(open)) === `${target4.date} ${target4.startMin}`, `with no cancellation window set, a deposit session moves freely (got ${r.statusCode} ${r.body?.error || ''})`);

  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id IN (${owner}, ${cu})`;
}

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(() => {
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
