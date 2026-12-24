// Two bookings written in the same millisecond: exactly one keeps the slot.
//
// After a booking is written it checks whether enough bookings for that
// time "rank before" it, and gives the slot up if so. The ranking compared
// the database's creation time (microseconds) with the time the row came
// back as in JavaScript (milliseconds, rounded down). Two rows written in
// the same millisecond each looked LATER than the other's rounded time, so
// neither gave way and both kept the slot. The ranking is now done inside
// the database against the row itself.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/booking-race-tiebreak.test.mjs
import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { losesBookingRace } from '../api/_lib/calendar.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function run() {
  await ensureSchemaApplied();
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`brt-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${uid}, 'Tie Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  const svc = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes) VALUES (${wid}, 'Session', 50, 60) RETURNING id`).rows[0].id;
  const other = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes) VALUES (${wid}, 'Other', 50, 60) RETURNING id`).rows[0].id;

  // A booking with an exact creation time (microseconds matter here).
  const mk = async (date, startMin, createdAt, extra = {}) => (await sql.query(
    `INSERT INTO bookings (workspace_id, service_id, client_name, client_email, date, start_min, end_min, created_at, recurrence_rule)
     VALUES ($1,$2,'Racer','racer@example.com',$3,$4,$5,$6::timestamptz,$7) RETURNING *`,
    [wid, extra.service || svc, date, startMin, startMin + 60, createdAt, extra.rule || null])).rows[0];
  // Called exactly as the booking endpoints call it: with the row they got back.
  const loses = (row, date = null, capacity = 1) => losesBookingRace({
    workspaceId: wid, dateISO: date || row.date.toISOString().slice(0, 10), start: row.start_min, end: row.end_min,
    serviceId: row.service_id, capacity, bookingId: row.id, createdAt: row.created_at,
  });
  const day = (n) => new Date(Date.now() + (30 + n) * 864e5).toISOString().slice(0, 10);

  console.log('\n[1] same millisecond, different microseconds');
  let a = await mk(day(1), 600, '2026-11-02 10:00:00.123100+00');
  let b = await mk(day(1), 600, '2026-11-02 10:00:00.123900+00');
  assert(a.created_at.getTime() === b.created_at.getTime(), 'in JavaScript the two creation times are identical');
  let la = await loses(a), lb = await loses(b);
  assert(la === false, 'the earlier one keeps the slot');
  assert(lb === true, 'the later one gives it up');
  assert([la, lb].filter(Boolean).length === 1, 'exactly one of the two gives way');

  console.log('\n[2] the very same instant');
  a = await mk(day(2), 600, '2026-11-02 10:00:00.500500+00');
  b = await mk(day(2), 600, '2026-11-02 10:00:00.500500+00');
  la = await loses(a); lb = await loses(b);
  assert([la, lb].filter(Boolean).length === 1, 'exactly one gives way (decided by id)');
  assert((a.id < b.id ? lb : la) === true, 'the one with the later id');

  console.log('\n[3] overlapping, not identical, times');
  a = await mk(day(3), 600, '2026-11-02 10:00:00.700100+00');
  b = await mk(day(3), 630, '2026-11-02 10:00:00.700200+00', { service: other });
  la = await loses(a); lb = await loses(b);
  assert(la === false && lb === true, 'the later of two overlapping bookings gives way');

  console.log('\n[4] a class with two places');
  const rows = [];
  for (const us of ['100', '200', '300']) rows.push(await mk(day(4), 600, `2026-11-02 10:00:01.000${us}+00`));
  const outs = [];
  for (const r of rows) outs.push(await loses(r, null, 2));
  assert(outs.join() === 'false,false,true', `the first two keep their places, the third does not (${outs.join()})`);

  console.log('\n[5] a repeating booking written in the same millisecond');
  // A weekly series whose first visit is a week before the day in question.
  const first = day(5), next = new Date(new Date(`${first}T00:00:00Z`).getTime() + 7 * 864e5).toISOString().slice(0, 10);
  const series = await mk(first, 600, '2026-11-02 10:00:02.000100+00', { rule: 'weekly' });
  const single = await mk(next, 600, '2026-11-02 10:00:02.000900+00', { service: other });
  assert((await loses(single, next)) === true, 'a single booking written just after the series gives way to it');
  const early = await mk(new Date(new Date(`${first}T00:00:00Z`).getTime() + 14 * 864e5).toISOString().slice(0, 10), 600, '2026-11-02 10:00:01.999900+00', { service: other });
  assert((await loses(early)) === false, 'one written just before the series keeps its slot');
  assert(series.created_at.getTime() - early.created_at.getTime() === 1, '(they are a millisecond apart at most)');

  console.log('\n[6] ordinary cases are unchanged');
  a = await mk(day(6), 600, '2026-11-01 09:00:00+00');
  b = await mk(day(6), 600, '2026-11-02 09:00:00+00');
  assert((await loses(a)) === false && (await loses(b)) === true, 'a day apart: the later one gives way');
  const alone = await mk(day(7), 600, '2026-11-02 09:00:00+00');
  assert((await loses(alone)) === false, 'a booking with no rival keeps its slot');
  await sql`UPDATE bookings SET cancelled_at = NOW() WHERE id = ${a.id}`;
  assert((await loses(b)) === false, 'a cancelled rival does not count');
  assert((await losesBookingRace({ workspaceId: wid, dateISO: day(6), start: 600, end: 660, serviceId: svc, capacity: 1, bookingId: '00000000-0000-4000-8000-000000000000' })) === false, 'a booking that is already gone does not "lose"');

  console.log('\n[7] source');
  const src = fs.readFileSync(new URL('../api/_lib/calendar.js', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export async function losesBookingRace'));
  assert(/\(b\.created_at, b\.id\) < \(me\.created_at, me\.id\)/.test(fn) && !/\$\{createdAt\}/.test(fn.slice(0, 3500)), 'the order is decided in the database, not from a JavaScript date');

  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
