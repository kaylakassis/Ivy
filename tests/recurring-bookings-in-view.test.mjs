// A repeating booking stays on the calendar after its first week.
//
// A repeating booking is ONE row, dated at its first visit, with a rule
// (weekly, every two weeks, monthly). Later visits are drawn from the rule.
// Three places filtered that row by its own date, so a series that started
// before the window being looked at was not returned at all:
//
//   - GET /api/calendar?from=&to=   the owner's (and a helper's) calendar
//   - GET /api/dashboard            the Today and Tomorrow lists
//   - GET /api/calendar/feed/:token the calendar an owner subscribes to
//
//   [1] calendar: a series that started weeks ago is returned for this
//       week; an ended series and an out-of-window one-off are not
//   [2] dashboard: today's and tomorrow's visits of older series appear,
//       a cancelled visit does not, "done" is per visit
//   [3] subscribed feed: a series older than 30 days is still sent
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/recurring-bookings-in-view.test.mjs
import crypto from 'node:crypto';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { recurringOccursOn } from '../api/_lib/calendar.js';
import calendarHandler from '../api/calendar/index.js';
import dashboardHandler from '../api/dashboard.js';
import feedHandler from '../api/calendar/feed/[token].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const iso = (d) => d.toISOString().slice(0, 10);
const daysFromToday = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
    send(s) { this.body = s; return this; },
  };
}
const IP = `10.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}.9`;
async function get(handler, { cookie, query = {} } = {}) {
  const res = mkRes();
  await handler({ method: 'GET', url: '/t', query, headers: { host: 'www.joinivy.ai', 'x-forwarded-for': IP, 'user-agent': 'test', ...(cookie ? { cookie } : {}) } }, res);
  return res;
}

async function run() {
  await ensureSchemaApplied();
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`rb-${S}@example.com`}, 'x', 'Rec Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, 'Rec Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const feedToken = `feed-${S}-${crypto.randomBytes(8).toString('hex')}`;
  // UTC so "today" here and "today" in the database agree whatever the hour.
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, ical_feed_token_hash)
    VALUES (${wid}, 'Rec Studio', ${`rb-${S}`}, 'UTC', ${crypto.createHash('sha256').update(feedToken).digest('hex')})
    ON CONFLICT (workspace_id) DO UPDATE SET timezone = 'UTC', ical_feed_token_hash = EXCLUDED.ical_feed_token_hash`;
  const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, 'Pat', ${`rb-pat-${S}@example.com`}, 'active') RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(uid)}`;
  const mk = (name, date, { rule = null, until = null, start = 600, cancelled = [], log = {} } = {}) => sql`
    INSERT INTO bookings (workspace_id, client_id, client_name, date, start_min, end_min, recurrence_rule, recurrence_until, cancelled_occurrences, completion_log)
    VALUES (${wid}, ${cid}, ${name}, ${date}, ${start}, ${start + 60}, ${rule}, ${until}, ${cancelled}::date[], ${JSON.stringify(log)}::jsonb)
    RETURNING id`.then((r) => r.rows[0].id);

  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the calendar');
    const weeklyOld = await mk('weekly, started 5 weeks ago', daysFromToday(-35), { rule: 'weekly' });
    const monthlyOld = await mk('monthly, started 4 months ago', daysFromToday(-120), { rule: 'monthly', start: 700 });
    const ended = await mk('weekly, ended 3 weeks ago', daysFromToday(-70), { rule: 'weekly', until: daysFromToday(-21), start: 800 });
    const future = await mk('weekly, starts in 2 months', daysFromToday(60), { rule: 'weekly', start: 900 });
    const oneOffIn = await mk('one-off tomorrow', daysFromToday(1), { start: 1000 });
    const oneOffOld = await mk('one-off 5 weeks ago', daysFromToday(-35), { start: 1100 });

    // What the calendar screen asks for: a week back, a few weeks ahead.
    let r = await get(calendarHandler, { cookie, query: { from: daysFromToday(-7), to: daysFromToday(21) } });
    let ids = (r.body?.calendar?.bookings || []).map((b) => b.id);
    assert(r.statusCode === 200, `calendar answers (${r.statusCode})`);
    assert(ids.includes(weeklyOld), 'a weekly booking that started 5 weeks ago is returned for this week');
    assert(ids.includes(monthlyOld), 'a monthly booking that started 4 months ago is returned');
    assert(ids.includes(oneOffIn), 'a one-off inside the window is returned');
    assert(!ids.includes(ended), 'a series that ended before the window is not returned');
    assert(!ids.includes(future), 'a series that starts after the window is not returned');
    assert(!ids.includes(oneOffOld), 'a one-off before the window is not returned (the window still bounds the load)');
    const sent = (r.body?.calendar?.bookings || []).find((b) => b.id === weeklyOld);
    assert(sent?.date === daysFromToday(-35) && sent?.recurrenceRule === 'weekly', 'the series is sent as its one row (first date + rule) for the screen to draw from');
    // A window in the past that the ended series still covered.
    r = await get(calendarHandler, { cookie, query: { from: daysFromToday(-42), to: daysFromToday(-28) } });
    ids = (r.body?.calendar?.bookings || []).map((b) => b.id);
    assert(ids.includes(ended) && ids.includes(oneOffOld) && ids.includes(weeklyOld) && !ids.includes(oneOffIn), 'looking back: the then-running series and that week\'s one-off are returned');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the dashboard: Today and Tomorrow');
    const today = daysFromToday(0); const tomorrow = daysFromToday(1);
    const wkToday = await mk('weekly, lands today', daysFromToday(-28), { rule: 'weekly', start: 540, log: { [daysFromToday(-7)]: { completedAt: 'x', notes: 'last week' } } });
    const wkTomorrow = await mk('weekly, lands tomorrow', daysFromToday(-27), { rule: 'weekly', start: 560 });
    const biweekOff = await mk('every two weeks, not this week', daysFromToday(-7), { rule: 'biweekly', start: 580 });
    const wkCancelled = await mk('weekly, today cancelled', daysFromToday(-14), { rule: 'weekly', start: 600, cancelled: [today] });
    const wkDone = await mk('weekly, today done', daysFromToday(-21), { rule: 'weekly', start: 620, log: { [today]: { completedAt: 'x', notes: 'done' } } });
    assert(recurringOccursOn({ recurrence_rule: 'weekly', date: daysFromToday(-28), cancelled_occurrences: [] }, today) === true, 'the stepping rule agrees a weekly series from 4 weeks ago lands today');

    r = await get(dashboardHandler, { cookie });
    const tIds = (r.body?.today || []).map((b) => b.id);
    const mIds = (r.body?.tomorrow || []).map((b) => b.id);
    assert(r.statusCode === 200, `dashboard answers (${r.statusCode})`);
    assert(tIds.includes(wkToday), "today's visit of a weekly client who started 4 weeks ago is on Today");
    assert(mIds.includes(wkTomorrow) && !tIds.includes(wkTomorrow), "tomorrow's visit of a weekly client is on Tomorrow, not Today");
    assert(mIds.includes(oneOffIn), 'the one-off tomorrow is still on Tomorrow');
    assert(!tIds.includes(biweekOff) && !mIds.includes(biweekOff), 'a fortnightly client whose visit is next week is on neither');
    assert(!tIds.includes(wkCancelled), 'a visit the client cancelled for today is not on Today');
    assert(!tIds.includes(weeklyOld) || recurringOccursOn({ recurrence_rule: 'weekly', date: daysFromToday(-35), cancelled_occurrences: [] }, today), 'a series only shows on the days it lands on');
    const tItem = (id) => (r.body?.today || []).find((b) => b.id === id);
    assert(tItem(wkToday)?.date === today && tItem(wkToday)?.completed === false, "today's visit carries today's date and is not marked done because last week's was");
    assert(tItem(wkDone)?.completed === true, 'a visit completed today is marked done');
    const starts = (r.body?.today || []).map((b) => b.startMin);
    assert(starts.every((v, i) => i === 0 || starts[i - 1] <= v), 'Today is in time order with the series visits slotted in');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] the subscribed calendar feed');
    r = await get(feedHandler, { query: { token: feedToken } });
    const ics = String(r.body || '');
    assert(r.statusCode === 200 && /BEGIN:VCALENDAR/.test(ics), `feed answers with a calendar (${r.statusCode})`);
    assert(ics.includes(weeklyOld) && /RRULE:FREQ=WEEKLY/.test(ics), 'a weekly series that started more than 30 days ago is still in the feed, with its rule');
    assert(ics.includes(monthlyOld), 'so is a monthly series from 4 months ago');
    assert(!ics.includes(oneOffOld), 'a one-off from 5 weeks ago is left out, as before');
    assert(!ics.includes(await mk('weekly, ended long ago', daysFromToday(-200), { rule: 'weekly', until: daysFromToday(-100), start: 1200 })), 'a series that ended more than 30 days ago is left out');
    // Times and skipped dates are real calendar values (the feed used to
    // fail outright: the database returns dates as Date objects, not text).
    assert(/DTSTART:\d{8}T\d{6}Z/.test(ics) && !/NaN|Invalid/.test(ics), 'every start time is a real date-time');
    const ymd = (s) => s.replace(/-/g, '');
    assert(ics.includes(`EXDATE;VALUE=DATE:${ymd(daysFromToday(0))}`), "a cancelled visit is sent as a skipped date in the calendar's own format");

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] a cancelled visit frees its slot');
    const { hasConflict } = await import('../api/_lib/calendar.js');
    // "weekly, today cancelled" (10:00 to 11:00) has today's visit cancelled.
    const other = await mk('probe series', daysFromToday(-14), { rule: 'weekly', start: 1300 });
    assert(await hasConflict({ workspaceId: wid, dateISO: today, start: 1300, end: 1360 }) === true, 'a repeating visit that is on today still blocks its slot');
    await sql`UPDATE bookings SET cancelled_occurrences = ARRAY[${today}]::date[] WHERE id = ${other}`;
    assert(await hasConflict({ workspaceId: wid, dateISO: today, start: 1300, end: 1360 }) === false, 'once that one visit is cancelled the slot can be booked again');
    assert(recurringOccursOn({ recurrence_rule: 'weekly', date: new Date(`${daysFromToday(-14)}T00:00:00Z`), cancelled_occurrences: [new Date(`${today}T00:00:00Z`)] }, today) === false, 'the stepping rule reads dates the database hands back as Date objects');
  } finally {
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
