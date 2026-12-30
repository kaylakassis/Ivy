// Calendar files and the calendar feed.
//   [1] the subscribed feed is not kept by shared caches, so a link the
//       owner replaces stops working at once (it used to answer from the
//       CDN for 15 more minutes)
//   [2] an invite names the business's published contact address as its
//       organizer, never the owner's sign-in address
//   [3] no text in a calendar file can start a line of its own: every kind
//       of line break is escaped and control characters are dropped
//   [4] a display name cannot end its own parameter and pose as the address
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-calendar-files.test.mjs
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { buildBookingInvite, buildICalFeed } from '../api/_lib/ical.js';
import { inviteUrlFor, loadBookingForInvite, buildInviteIcs } from '../api/_lib/calendarLinks.js';
import * as calendarLib from '../api/_lib/calendar.js';
import feedHandler from '../api/calendar/feed/[token].js';
import inviteHandler from '../api/calendar/invite.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
// Not there before the fix: the "before" run still loads, and fails on it.
const publicContactEmail = calendarLib.publicContactEmail || (() => undefined);

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, send(b) { this.body = b; return this; }, end(b) { if (b !== undefined) this.body = b; return this; } };
}
let ipN = 0;
async function get(handler, query) {
  const r = mockRes();
  await handler({ method: 'GET', url: '/test', query, headers: { host: 'localhost:3000', 'x-forwarded-for': `198.18.13.${(ipN++ % 200) + 10}` } }, r);
  return r;
}
// The file as a calendar app reads it: folded lines joined, then one
// entry per real line. Any character an app may treat as a line end counts.
const unfold = (ics) => String(ics).replace(/\r\n[ \t]/g, '');
const lines = (ics) => unfold(ics).split(/\r\n|[\r\n\u000B\u000C\u0085\u2028\u2029]/).filter(Boolean);
const names = (ics) => lines(ics).map((l) => l.split(/[:;]/)[0]);
const S = Date.now();
const users = [];

async function run() {
  await ensureSchemaApplied();
  const OWNER = `calfiles-owner-${S}@example.com`;
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${OWNER}, 'x', 'Kay', NOW()) RETURNING id`).rows[0];
  users.push(u.id);
  const ws = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.id}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const token = crypto.randomBytes(24).toString('hex');
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, ical_feed_token_hash, biz_contact)
    VALUES (${ws}, 'Kay Studio', ${`calfiles-${S}`}, 'UTC', ${crypto.createHash('sha256').update(token).digest('hex')}, NULL)
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = 'Kay Studio', timezone = 'UTC', ical_feed_token_hash = EXCLUDED.ical_feed_token_hash, biz_contact = NULL`;
  const booking = (await sql`INSERT INTO bookings (workspace_id, client_name, client_email, date, start_min, end_min)
    VALUES (${ws}, 'Mia Client', ${`calfiles-mia-${S}@example.com`}, CURRENT_DATE + 3, 600, 660) RETURNING id`).rows[0].id;

  console.log('\n[1] the subscribed feed');
  let r = await get(feedHandler, { token });
  const cc = String(r.headers['cache-control'] || '');
  assert(r.statusCode === 200 && /BEGIN:VCALENDAR/.test(String(r.body)), `the feed answers (${r.statusCode})`);
  assert(/\bprivate\b/.test(cc) && !/\bpublic\b/.test(cc) && !/s-maxage/.test(cc), `only the asking app may keep a copy (${cc})`);
  assert(/max-age=900/.test(cc), 'calendar apps are still told to come back in 15 minutes');
  // The owner replaces the link: the old one is refused, and with no shared
  // cache holding the old answer that is the end of it.
  await sql`UPDATE calendar_settings SET ical_feed_token_hash = ${crypto.createHash('sha256').update('a-new-link-' + token).digest('hex')} WHERE workspace_id = ${ws}`;
  r = await get(feedHandler, { token });
  assert(r.statusCode === 404, `a replaced link is refused (${r.statusCode})`);

  console.log('\n[2] the organizer of an invite');
  const organizer = (ics) => lines(ics).find((l) => l.startsWith('ORGANIZER')) || '';
  const url = new URL(inviteUrlFor(booking));
  const q = { b: url.searchParams.get('b'), s: url.searchParams.get('s') };
  r = await get(inviteHandler, q);
  assert(r.statusCode === 200 && /BEGIN:VEVENT/.test(String(r.body)), `the one-tap calendar file opens (${r.statusCode})`);
  assert(!String(r.body).toLowerCase().includes(OWNER), 'it does not carry the owner\'s sign-in address');
  assert(/:mailto:no-reply@joinivy\.ai$/.test(organizer(r.body)) && /CN=Kay Studio/.test(organizer(r.body)), `with no published address the organizer is the business name on a no-reply mailbox (${organizer(r.body)})`);
  await sql`UPDATE calendar_settings SET biz_contact = ${'12 Main St\n(512) 555-0100 · hello@kaystudio.example.'} WHERE workspace_id = ${ws}`;
  r = await get(inviteHandler, q);
  assert(/:mailto:hello@kaystudio\.example$/.test(organizer(r.body)) && !String(r.body).toLowerCase().includes(OWNER), `with one, the organizer is the published address (${organizer(r.body)})`);
  const row = await loadBookingForInvite({ bookingId: booking, workspaceId: ws });
  assert(!JSON.stringify(row).toLowerCase().includes(OWNER) && !buildInviteIcs({ ...row, owner_email: OWNER }).toLowerCase().includes(OWNER), 'the emailed invite is built the same way, whatever the row carries');
  assert(publicContactEmail('Call (512) 555-0100 or write to Hello.There+x@kay-studio.co.uk, thanks') === 'Hello.There+x@kay-studio.co.uk'
    && publicContactEmail('12 Main St, no address here') === null && publicContactEmail(null) === null && publicContactEmail('a@b') === null, 'publicContactEmail: the first address in the contact text, or nothing');

  console.log('\n[3] no text can start a line of its own');
  const BREAKS = { 'a lone carriage return': '\r', 'a line feed': '\n', 'CR LF': '\r\n', 'a vertical tab': '\u000B', 'a form feed': '\u000C', 'next-line (U+0085)': '\u0085', 'a line separator (U+2028)': '\u2028', 'a paragraph separator (U+2029)': '\u2029' };
  const base = { date: '2026-08-14', startMin: 570, endMin: 630, bookingId: 'abc123', organizerEmail: 'hello@kaystudio.example', attendeeEmail: 'mia@example.com' };
  const allowed = new Set(['BEGIN', 'END', 'VERSION', 'PRODID', 'CALSCALE', 'METHOD', 'UID', 'SEQUENCE', 'DTSTAMP', 'DTSTART', 'DTEND', 'SUMMARY', 'STATUS', 'TRANSP', 'ORGANIZER', 'ATTENDEE', 'LOCATION', 'URL', 'DESCRIPTION']);
  for (const [label, br] of Object.entries(BREAKS)) {
    const evil = `Nice${br}ATTENDEE:mailto:thief@evil.example${br}URL:https://evil.example/pay`;
    const ics = buildBookingInvite({ ...base, bizName: evil, serviceName: evil, attendeeName: evil, locationAddress: evil, description: evil, url: `https://ok.example/${br}X-EVIL:1` });
    const ls = lines(ics);
    const att = ls.filter((l) => l.startsWith('ATTENDEE'));
    const urls = ls.filter((l) => l.startsWith('URL'));
    assert(names(ics).every((n) => allowed.has(n)) && att.length === 1 && /:mailto:mia@example\.com$/.test(att[0]) && urls.length === 1 && !ls.some((l) => l.startsWith('X-EVIL')),
      `${label}: one attendee, one link, no made-up line`);
  }
  const note = buildBookingInvite({ ...base, description: 'Line one\r\nLine two\rLine three\nLine four' });
  assert(/DESCRIPTION:Line one\\nLine two\\nLine three\\nLine four/.test(unfold(note)), 'line breaks in a note are kept as breaks inside the note');
  const ctl = buildBookingInvite({ ...base, description: 'a\u0000b\u0007c\u001Bd\u007Fe\tf' });
  assert(/DESCRIPTION:abcde f/.test(unfold(ctl)) && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(ctl), 'other control characters are dropped (a tab becomes a space)');
  const feed = buildICalFeed({ bizName: `Kay${'\r'}X-EVIL:1`, timezone: 'UTC', services: [{ id: 's1', name: `Cut${'\u2028'}ATTENDEE:mailto:thief@evil.example` }],
    bookings: [{ id: 'b1', service_id: 's1', client_name: `Mia${'\r'}X-EVIL:2`, date: '2026-08-14', start_min: 600, end_min: 660, cancelled_occurrences: [] }] });
  assert(!lines(feed).some((l) => /^(X-EVIL|ATTENDEE)/.test(l)), 'the subscribed feed is protected the same way');

  console.log('\n[4] a display name cannot pose as the address');
  const posed = buildBookingInvite({ ...base, bizName: 'Kay:mailto:thief@evil.example', attendeeName: 'Mia";X-P=1:mailto:thief@evil.example' });
  const org = lines(posed).find((l) => l.startsWith('ORGANIZER'));
  const att = lines(posed).find((l) => l.startsWith('ATTENDEE'));
  assert(org === 'ORGANIZER;CN="Kay:mailto:thief@evil.example":mailto:hello@kaystudio.example', `a business name with a colon stays inside its quotes (${org})`);
  assert(/^ATTENDEE;CN="[^"]*";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:mia@example\.com$/.test(att || ''), `a client name with a quote and a colon stays inside its quotes (${att})`);
  const plainName = lines(buildBookingInvite({ ...base, bizName: 'Bright & Co.', attendeeName: 'Mia Client' }));
  assert(plainName.includes('ORGANIZER;CN=Bright & Co.:mailto:hello@kaystudio.example') && plainName.some((l) => l.startsWith('ATTENDEE;CN=Mia Client;')), 'an ordinary name is written as before');
  const badMail = lines(buildBookingInvite({ ...base, organizerEmail: 'a@b.example\rX-EVIL:1', attendeeEmail: 'x@y.example:mailto:thief@evil.example' }));
  assert(badMail.some((l) => /^ORGANIZER.*:mailto:no-reply@joinivy\.ai$/.test(l)) && !badMail.some((l) => /^(ATTENDEE|X-EVIL)/.test(l)), 'an address that is not a plain address is not used');
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
