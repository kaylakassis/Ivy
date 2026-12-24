// A refused booking does not use up a paid package session.
//
// When the owner books a client and pays with a package session, the
// session was taken from the package BEFORE the chosen staff member was
// checked. If that check refused the booking ("Unknown or inactive staff
// member"), the session was already gone and was never given back. Each
// retry took another one.
//
//   [1] a booking refused for its staff member leaves the package untouched,
//       however many times it is retried
//   [2] the same booking with a real staff member uses exactly one session
//   [3] a staff member from another business is refused the same way
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/package-session-kept-on-refusal.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import ownerBookingsHandler from '../api/calendar/bookings.js';
import clientPackagesHandler from '../api/clients/[id]/packages.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const HOST = 'www.joinivy.ai';
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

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
let ipN = 1;
const req = ({ method = 'GET', cookie, query = {}, body = {} } = {}) => ({ method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': `198.23.0.${(ipN++ % 250) + 1}`, cookie } });
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }

const users = [];
async function mkBiz(label) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`psk-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(u);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${`psk-${label}-${S}`})
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${`psk-${label}-${S}`}`;
  const svc = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, visibility) VALUES (${wid}, 'Session', 50, 60, 'public') RETURNING id`).rows[0].id;
  const staff = (await sql`INSERT INTO staff_members (workspace_id, name, active) VALUES (${wid}, ${`${label} Staff`}, TRUE) RETURNING id`).rows[0].id;
  const gone = (await sql`INSERT INTO staff_members (workspace_id, name, active) VALUES (${wid}, 'Left Last Year', FALSE) RETURNING id`).rows[0].id;
  return { wid, svc, staff, gone, cookie: `ivy_session=${signSession(u)}` };
}
function tuesday(n) {
  const d = new Date(Date.now() + (7 + n * 7) * 864e5);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

async function run() {
  await ensureSchemaApplied();
  try {
    const A = await mkBiz('a');
    const B = await mkBiz('b');
    const email = `psk-client-${S}@example.com`;
    const clientId = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${A.wid}, 'Ana Client', ${email}, 'active') RETURNING id`).rows[0].id;
    const sold = await call(clientPackagesHandler, req({ method: 'POST', cookie: A.cookie, query: { id: clientId }, body: { name: '3 Sessions', sessionCount: 3, price: 120 } }));
    if (sold.statusCode !== 201) throw new Error(`could not set up the package: ${sold.statusCode} ${JSON.stringify(sold.body)}`);
    const cp = sold.body.package;
    const left = async () => Number((await sql`SELECT credits_remaining FROM client_packages WHERE id = ${cp.id}`).rows[0].credits_remaining);
    const bookings = async () => (await sql`SELECT COUNT(*)::int AS n FROM bookings WHERE workspace_id = ${A.wid}`).rows[0].n;
    const book = (staffId, week) => call(ownerBookingsHandler, req({ method: 'POST', cookie: A.cookie, body: {
      serviceId: A.svc, clientId, clientName: 'Ana Client', clientEmail: email, date: tuesday(week), startMin: 600, endMin: 660,
      clientPackageId: cp.id, staffId, skipConflictCheck: true } }));
    assert(await left() === 3, 'the client has a package with 3 sessions');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] refused for its staff member');
    let r = await book(A.gone, 0);
    assert(r.statusCode === 400 && /staff member/i.test(JSON.stringify(r.body)), `a staff member who is no longer active: refused (${r.statusCode})`);
    assert(await left() === 3 && await bookings() === 0, 'the package still has 3 sessions and no booking was made');
    r = await book(A.gone, 0); r = await book(A.gone, 0); r = await book('00000000-0000-0000-0000-000000000000', 0);
    assert(r.statusCode === 400 && await left() === 3, 'three more tries (one with an unknown id): still 3 sessions');
    const usage = (await sql`SELECT COUNT(*)::int AS n FROM bookings WHERE client_package_id = ${cp.id}`).rows[0].n;
    assert(usage === 0, 'nothing is recorded against the package');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] with a real staff member');
    r = await book(A.staff, 0);
    assert(r.statusCode === 201 || r.statusCode === 200, `the booking is made (${r.statusCode})`);
    assert(await left() === 2 && await bookings() === 1, 'and uses exactly one session');
    r = await book(null, 1);
    assert((r.statusCode === 201 || r.statusCode === 200) && await left() === 1, 'a booking with no staff member chosen works as before');

    // ════════════════════════════════════════════════════════════════
    console.log("\n[3] another business's staff member");
    r = await book(B.staff, 2);
    assert(r.statusCode === 400 && await left() === 1 && await bookings() === 2, 'refused, and the last session is still there');
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
