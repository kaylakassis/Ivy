// A client never receives the owner's private notes about them.
//
// When a client changes their own booking in the portal (moves it, or
// cancels one visit of a repeating booking), the answer used to be the
// booking in the OWNER's shape: the owner's private notes, every visit's
// completion note including the ones marked "not visible to the client",
// and the fee and deposit bookkeeping.
//
//   [1] cancelling one visit: the answer has none of that
//   [2] the client still gets what they are allowed to see
//   [3] the code cannot quietly go back to the owner's shape
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/portal-booking-owner-notes.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import meBookingHandler from '../api/me/bookings/[id].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const HOST = 'www.joinivy.ai';
const daysFromToday = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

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
async function patch(cookie, id, body) {
  const res = mkRes();
  await meBookingHandler({ method: 'PATCH', url: '/t', query: { id }, body,
    headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'user-agent': 'test', cookie } }, res);
  return res;
}

async function run() {
  await ensureSchemaApplied();
  const mkUser = (label, email) => sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`.then((r) => r.rows[0].id);
  const owner = await mkUser('Owner', `pn-owner-${S}@example.com`);
  const clientEmail = `pn-client-${S}@example.com`;
  const clientUser = await mkUser('Casey', clientEmail);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${owner}, 'Notes Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wid}, 'Notes Studio', ${`pn-${S}`}, 'UTC')
    ON CONFLICT (workspace_id) DO UPDATE SET timezone = 'UTC'`;
  const cid = (await sql`INSERT INTO clients (workspace_id, user_id, name, email, stage) VALUES (${wid}, ${clientUser}, 'Casey', ${clientEmail}, 'active') RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(clientUser)}`;

  const SECRET = `Owner eyes only ${S}: late payer, watch the knee`;
  const HIDDEN = `Hidden from client ${S}: was rude to staff`;
  const SHOWN = `For the client ${S}: great progress today`;
  const lastWeek = daysFromToday(-7); const twoWeeksAgo = daysFromToday(-14); const nextWeek = daysFromToday(7);
  const bid = (await sql`
    INSERT INTO bookings (workspace_id, client_id, client_name, client_email, date, start_min, end_min, recurrence_rule, notes, private_notes,
                          completion_log, fee_charge_error, deposit_refund_error, booking_total)
    VALUES (${wid}, ${cid}, 'Casey', ${clientEmail}, ${twoWeeksAgo}, 600, 660, 'weekly', 'Please ring the bell', ${SECRET},
            ${JSON.stringify({
              [twoWeeksAgo]: { completedAt: '2026-01-01T10:00:00Z', notes: HIDDEN, visibleToClient: false, attachments: [] },
              [lastWeek]: { completedAt: '2026-01-08T10:00:00Z', notes: SHOWN, visibleToClient: true, attachments: [] },
            })}::jsonb, 'card_declined: internal detail', 'refund failed: internal detail', 120)
    RETURNING id`).rows[0].id;

  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] cancelling one visit does not hand over the owner\'s view');
    const r = await patch(cookie, bid, { cancelOccurrence: nextWeek });
    const raw = JSON.stringify(r.body || {});
    assert(r.statusCode === 200 && r.body?.booking?.id === bid, `the client can cancel one visit (${r.statusCode} ${raw.slice(0, 120)})`);
    assert(!raw.includes(SECRET) && !('privateNotes' in (r.body?.booking || {})), "the owner's private notes are not in the answer");
    assert(!raw.includes(HIDDEN), 'a completion note marked "not visible to the client" is not in the answer');
    assert(!/internal detail/.test(raw) && !('feeChargeError' in r.body.booking) && !('depositRefundError' in r.body.booking), 'fee and refund error details are not in the answer');
    for (const k of ['clientEmail', 'clientPackageId', 'bookingTotal', 'payment', 'feeChargedAmount', 'giftCardCreditCents', 'tipAmount', 'feeInvoiceId', 'source', 'staffId', 'customFieldValues']) {
      assert(!(k in r.body.booking), `no "${k}" from the owner's bookkeeping`);
    }

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the client still gets what is theirs');
    const b = r.body.booking;
    assert(b.date === twoWeeksAgo && b.startMin === 600 && b.endMin === 660 && b.recurrenceRule === 'weekly', 'their booking: date, time and that it repeats');
    assert(Array.isArray(b.cancelledOccurrences) && b.cancelledOccurrences.includes(nextWeek), 'the visit they just cancelled is recorded as skipped');
    assert(b.notes === 'Please ring the bell', 'the note they wrote themselves');
    assert(b.completionLog?.[lastWeek]?.notes === SHOWN && !(twoWeeksAgo in (b.completionLog || {})), 'the completion note meant for them, and only that one');
    assert(!('visibleToClient' in (b.completionLog?.[lastWeek] || {})), 'without the owner\'s visibility switch');
    const row = (await sql`SELECT private_notes, cancelled_occurrences::text[] AS skipped FROM bookings WHERE id = ${bid}`).rows[0];
    assert(row.private_notes === SECRET && row.skipped.includes(nextWeek), 'nothing was lost on the owner\'s side');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] the endpoint cannot quietly go back');
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const src = fs.readFileSync(path.join(root, 'api/me/bookings/[id].js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert(!/ok\(res,\s*\{\s*booking:\s*serializeBooking\(/.test(src), 'no answer in this file sends the owner-shaped booking');
    assert((src.match(/booking:\s*portalBooking\(/g) || []).length === 3, 'all three answers (moved, one visit cancelled, that visit was already cancelled) use the client-safe shape');
  } finally {
    await sql`DELETE FROM users WHERE id = ${owner}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${clientUser}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
