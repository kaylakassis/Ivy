// A public review needs a completed visit.
//
// Reviewing a business from its page only asked for "any booking or any
// message thread": a booking made a minute ago, one that was cancelled, or
// a single message qualified, and the review was public at once. Reviewing
// a booking only asked that it be dated today or earlier, so a visit booked
// for tonight could be reviewed this morning.
//
// A completed visit: not cancelled, not a no-show, not a request still
// waiting for the business, and over on the business's own clock.
//
//   [1] reviewing from the business page
//   [2] what the page says about whether you can review
//   [3] reviewing a booking, and the "leave a review" list
//   [4] reviews that already exist stay
//
// Run: node --import ./tests/bootstrap.mjs ./tests/review-completed-visit.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import bizReviews from '../api/businesses/[slug]/reviews.js';
import bizPage from '../api/businesses/[slug]/index.js';
import meReviews from '../api/me/reviews.js';
import pendingReviews from '../api/me/pending-reviews.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
// Each request from its own address, so the per-address limits on the
// review endpoints never decide a result here.
let ipN = 0;
const freshIp = () => { ipN += 1; return `198.18.${Math.floor(Math.random() * 250)}.${(ipN % 250) + 1}`; };
const req = ({ method = 'GET', cookie, query = {}, body } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', 'x-forwarded-for': freshIp(), ...(cookie ? { cookie } : {}) },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

async function run() {
  await ensureSchemaApplied();

  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`rcv-owner-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Visit Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  const slug = `rcv-${S}`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, discoverable)
    VALUES (${wid}, 'Visit Studio', ${slug}, 'UTC', TRUE)
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${slug}, timezone = 'UTC', discoverable = TRUE, biz_name = 'Visit Studio'`;

  // A signed-in person with a client record at the business.
  async function person(label) {
    const email = `rcv-${label}-${S}@example.com`;
    const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${email}, 'x', ${`${label} Person`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id)
      VALUES (${wid}, ${`${label} Person`}, ${email}, 'active', ${id}) RETURNING id`).rows[0].id;
    return { id, cid, email, cookie: `ivy_session=${signSession(id)}` };
  }
  // A booking for that person. `cols` are extra bookings columns.
  async function booking(p, date, startMin, endMin, cols = {}) {
    const id = (await sql`INSERT INTO bookings (workspace_id, client_id, client_name, client_email, date, start_min, end_min)
      VALUES (${wid}, ${p.cid}, 'x', ${p.email}, ${date}::date, ${startMin}, ${endMin}) RETURNING id`).rows[0].id;
    for (const [k, v] of Object.entries(cols)) await sql.query(`UPDATE bookings SET ${k} = $1 WHERE id = $2`, [v, id]);
    return id;
  }
  const post = (p, body = { rating: 1, text: 'Never go here' }) => call(bizReviews, req({ method: 'POST', cookie: p.cookie, query: { slug }, body }));
  const visible = async (p) => (await sql`SELECT COUNT(*)::int AS n FROM reviews WHERE workspace_id = ${wid} AND reviewer_user_id = ${p.id}`).rows[0].n;
  const nowIso = new Date().toISOString();

  console.log('\n[1] reviewing from the business page');
  const msgOnly = await person('msgonly');
  await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${wid}, ${msgOnly.cid})`;
  let r = await post(msgOnly);
  assert(r.statusCode === 400 && await visible(msgOnly) === 0, `someone who only sent a message cannot review (got ${r.statusCode})`);
  assert(typeof r.body?.error === 'string' && /visit/.test(r.body.error) && !/[\u2013\u2014]/.test(r.body.error), `and is told a visit is needed ("${r.body?.error}")`);

  const cancelled = await person('cancelled');
  await booking(cancelled, day(-3), 600, 660, { cancelled_at: nowIso });
  r = await post(cancelled);
  assert(r.statusCode === 400 && await visible(cancelled) === 0, `a cancelled booking does not count (got ${r.statusCode})`);

  const upcoming = await person('upcoming');
  await booking(upcoming, day(5), 600, 660);
  r = await post(upcoming);
  assert(r.statusCode === 400 && await visible(upcoming) === 0, `a booking that has not happened yet does not count (got ${r.statusCode})`);

  const tonight = await person('tonight');
  const tonightBooking = await booking(tonight, day(0), 1380, 1440);   // ends at midnight tonight
  r = await post(tonight);
  assert(r.statusCode === 400 && await visible(tonight) === 0, `nor does one later today (got ${r.statusCode})`);

  const noShow = await person('noshow');
  const noShowBooking = await booking(noShow, day(-2), 600, 660, { no_show_at: nowIso });
  r = await post(noShow);
  assert(r.statusCode === 400 && await visible(noShow) === 0, `a no-show is not a visit (got ${r.statusCode})`);

  const waiting = await person('waiting');
  await booking(waiting, day(-1), 600, 660, { requested_at: nowIso });
  r = await post(waiting);
  assert(r.statusCode === 400 && await visible(waiting) === 0, `a request the business never confirmed does not count (got ${r.statusCode})`);

  const skipped = await person('skipped');
  const skippedBooking = await booking(skipped, day(-7), 600, 660, { recurrence_rule: 'weekly' });
  await sql`UPDATE bookings SET cancelled_occurrences = ARRAY[${day(-7)}::date] WHERE id = ${skippedBooking}`;
  r = await post(skipped);
  assert(r.statusCode === 400 && await visible(skipped) === 0, `a repeating booking whose first visit was skipped does not count by itself (got ${r.statusCode})`);

  const visited = await person('visited');
  await booking(visited, day(-1), 600, 660);
  r = await post(visited, { rating: 5, text: 'Lovely' });
  assert(r.statusCode === 201 && r.body?.review?.status === 'visible' && await visible(visited) === 1, `someone who had a visit yesterday can review, and it is public (got ${r.statusCode})`);

  const approved = await person('approved');
  await booking(approved, day(-1), 600, 660, { requested_at: nowIso, request_decided_at: nowIso, request_decision: 'approved' });
  r = await post(approved, { rating: 4 });
  assert(r.statusCode === 201, `a visit that began as a request the business approved counts (got ${r.statusCode})`);

  const earlier = await person('earlier');
  await booking(earlier, day(-10), 600, 660, { cancelled_at: nowIso });
  await booking(earlier, day(-4), 600, 660);
  r = await post(earlier, { rating: 4 });
  assert(r.statusCode === 201, `one cancelled booking does not stop a review after a real visit (got ${r.statusCode})`);

  console.log('\n[2] what the business page says');
  const page = (p) => call(bizPage, req({ cookie: p.cookie, query: { slug } }));
  r = await page(msgOnly);
  assert(r.statusCode === 200 && r.body?.eligibility?.canReview === false && r.body.eligibility.reason === 'no-booking-or-message', `message only: the review form is not offered (canReview ${r.body?.eligibility?.canReview}, reason ${r.body?.eligibility?.reason})`);
  assert(r.body?.eligibility?.clientId === msgOnly.cid, 'they can still message the business from the page');
  r = await page(upcoming);
  assert(r.body?.eligibility?.canReview === false, 'upcoming booking: not offered');
  const fresh = await person('fresh');
  await booking(fresh, day(-1), 900, 960);
  r = await page(fresh);
  assert(r.body?.eligibility?.canReview === true && r.body.eligibility.reason === null, 'after a visit: offered');
  r = await page(visited);
  assert(r.body?.eligibility?.hasReviewed === true && r.body.eligibility.canReview === false, 'already reviewed: says so');

  console.log('\n[3] reviewing a booking');
  const rate = (p, bookingId) => call(meReviews, req({ method: 'POST', cookie: p.cookie, body: { bookingId, rating: 1, text: 'bad' } }));
  r = await rate(tonight, tonightBooking);
  assert(r.statusCode === 404 && await visible(tonight) === 0, `a visit later today cannot be reviewed before it happens (got ${r.statusCode})`);
  r = await rate(noShow, noShowBooking);
  assert(r.statusCode === 404 && await visible(noShow) === 0, `a no-show cannot be reviewed (got ${r.statusCode})`);
  r = await rate(skipped, skippedBooking);
  assert(r.statusCode === 404, `a repeating booking whose first visit was skipped cannot be reviewed yet (got ${r.statusCode})`);
  await sql`UPDATE bookings SET completion_log = ${JSON.stringify({ [day(0)]: { completedAt: nowIso } })}::jsonb WHERE id = ${skippedBooking}`;
  r = await rate(skipped, skippedBooking);
  assert(r.statusCode === 201, `once the business marks a later visit completed, it can (got ${r.statusCode})`);
  const freshBooking = (await sql`SELECT id FROM bookings WHERE client_id = ${fresh.cid}`).rows[0].id;
  let list = await call(pendingReviews, req({ cookie: fresh.cookie }));
  assert(list.statusCode === 200 && list.body?.bookings?.length === 1 && list.body.bookings[0].id === freshBooking, 'a finished visit is on the "leave a review" list');
  r = await call(meReviews, req({ method: 'POST', cookie: fresh.cookie, body: { bookingId: freshBooking, rating: 5, text: 'great' } }));
  assert(r.statusCode === 201 && r.body?.review?.bookingId === freshBooking, `and can be reviewed (got ${r.statusCode})`);
  list = await call(pendingReviews, req({ cookie: tonight.cookie }));
  assert(list.statusCode === 200 && list.body?.bookings?.length === 0, 'a visit later today is not on the list');
  list = await call(pendingReviews, req({ cookie: noShow.cookie }));
  assert(list.statusCode === 200 && list.body?.bookings?.length === 0, 'nor is a no-show');

  console.log('\n[4] reviews that already exist');
  // Posted under the old rule by someone who only ever sent a message.
  const legacy = await person('legacy');
  await sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${wid}, ${legacy.cid})`;
  const old = (await sql`INSERT INTO reviews (workspace_id, client_id, reviewer_user_id, reviewer_name, rating, text, status)
    VALUES (${wid}, ${legacy.cid}, ${legacy.id}, 'Legacy Person', 2, 'posted before the rule', 'visible') RETURNING id`).rows[0].id;
  r = await call(bizReviews, req({ query: { slug } }));
  assert(r.statusCode === 200 && r.body?.reviews?.some((x) => x.id === old && x.text === 'posted before the rule'), 'an older review is still shown');
  assert(r.body?.reviews?.some((x) => x.text === 'Lovely') && !r.body.reviews.some((x) => x.text === 'Never go here'), 'next to the new ones, and none of the refused ones');
  r = await page(legacy);
  assert(r.body?.eligibility?.hasReviewed === true, 'and its author is still told they have reviewed');
}

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(() => {
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
