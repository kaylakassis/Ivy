// One client per email address, whatever the capitals.
//
// A client the owner has on file as Jane@Example.com is the same person who
// books or buys as jane@example.com. Several places looked the address up
// with an exact match, found nothing, and made a second client record: her
// booking, her reminders, her purchases and any card on file then sat on a
// duplicate the owner did not know about. And where a business already had
// two records for one address, the three public checkouts could each attach
// a purchase to a different one.
//
//   [1] the shared rule (findClientByEmail): capitals ignored, one business
//       only, and always the same record among duplicates
//   [2] the public booking form
//   [3] a booking the owner adds by hand
//   [4] the owner's "find this client by email" lookup
//   [5] the shop checkout
//   [6] a membership bought on the payment page (the webhook finds the
//       client by the email the provider reports)
//   [7] a subscription started from the provider's dashboard
//   [8] joining a group chat by invite link
//   [9] duplicates: every checkout and booking lands on the same record
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/client-email-match.test.mjs
process.env.STRIPE_SECRET_KEY ||= 'sk_test_cem_platform';
process.env.JWT_SECRET ||= 'test_secret_for_local_dev_only_at_least_32_chars';
process.env.APP_URL ||= 'https://www.joinivy.ai';
process.env.SECRETS_KEY ||= 'a'.repeat(64);
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import { findClientByEmail } from '../api/_lib/clientResolve.js';
import { applySubscriptionState } from '../api/_lib/memberships.js';
import publicBooking from '../api/calendar/public/[slug].js';
import ownerBookings from '../api/calendar/bookings.js';
import clientsHandler from '../api/clients/index.js';
import shopCheckout from '../api/site/[handle]/checkout.js';
import legacyWebhook from '../api/webhooks/stripe/[workspaceId].js';
import { stripeHas, stripeHeld } from './_lib/stripeHas.mjs';
import membershipCheckout from '../api/memberships/checkout.js';
import packageCheckout from '../api/packages/checkout.js';
import programCheckout from '../api/programs/checkout.js';
import groupsList from '../api/messages/groups/index.js';
import groupInvites from '../api/messages/groups/[id]/invites.js';
import acceptInvite from '../api/me/groups/accept-invite.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const HOST = 'www.joinivy.ai';

// ── provider + mail mock ─────────────────────────────────────────────
const sessions = [];             // checkout sessions asked for
const dashCustomers = new Map(); // customer id → { email, name }, as the provider would answer
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
let seq = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); const method = (init.method || 'GET').toUpperCase();
  { const held = stripeHeld(u, method); if (held) return json(held); }
  if (!/api\.stripe\.com/.test(u)) return json({ id: `x_${++seq}` });
  const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
  let m;
  if (/\/v1\/checkout\/sessions$/.test(u) && method === 'POST') { sessions.push(body); return json({ id: `cs_cem_${S}_${++seq}`, url: `https://checkout.stripe.com/c/pay/${seq}` }); }
  if ((m = u.match(/\/v1\/customers\/([^/?]+)$/)) && method === 'GET') {
    const c = dashCustomers.get(m[1]);
    return c ? json({ id: m[1], ...c }) : json({ error: { message: 'No such customer' } }, 404);
  }
  return json({ id: `obj_${++seq}`, data: [] });
};
const lastSessionClient = () => sessions.at(-1)?.['metadata[client_id]'] || null;

// ── request helpers ──────────────────────────────────────────────────
function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined, req: null,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
    writeHead(c) { this.statusCode = c; return this; },
  };
}
const IPB = `10.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
let ipN = 0;
const mkReq = ({ method = 'POST', body = {}, query = {}, cookie = null } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': `${IPB}.${1 + (ipN++ % 200)}`, 'user-agent': 'test', ...(cookie ? { cookie } : {}) },
});
async function call(handler, r) { const res = mkRes(); res.req = r; await handler(r, res); return res; }
function sign(payload, secret) {
  const ts = Math.floor(Date.now() / 1000);
  return `t=${ts},v1=${crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex')}`;
}
let evtN = 0;
async function fireLegacy(type, object, workspaceId, secret) {
  // The per-business webhook reads the session back from Stripe before it
  // acts (tests/_lib/stripeHas.mjs): this is what Stripe holds.
  if (type.startsWith('checkout.session.')) stripeHas(object);
  const payload = JSON.stringify({ id: `evt_cem_${S}_${++evtN}`, type, data: { object } });
  const res = mkRes();
  await legacyWebhook({ method: 'POST', url: `/api/webhooks/stripe/${workspaceId}`, query: { workspaceId }, body: payload, headers: { 'stripe-signature': sign(payload, secret), 'content-type': 'application/json' } }, res);
  return res;
}

// ── fixtures ─────────────────────────────────────────────────────────
const fullWeek = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [{ start: 0, end: 1440 }]]));
const users = [];
async function mkBiz(label, { legacySecret = null, shop = false } = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`cem-${label}-${S}@example.com`}, 'x', ${`${label} Owner`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(uid);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const slug = `cem-${label}-${S}`;
  await sql.query(
    `INSERT INTO calendar_settings (workspace_id, biz_name, slug, slot_minutes, min_notice_hours, availability)
     VALUES ($1,$2,$3,30,0,$4::jsonb)
     ON CONFLICT (workspace_id) DO UPDATE SET biz_name=$2, slug=$3, slot_minutes=30, min_notice_hours=0, availability=$4::jsonb`,
    [wid, `${label} Studio`, slug, JSON.stringify(fullWeek)],
  );
  const acct = `acct_cem_${label}_${S}`;
  if (legacySecret) {
    await sql`INSERT INTO finance_settings (workspace_id, stripe_secret_encrypted, stripe_webhook_secret_encrypted, currency)
      VALUES (${wid}, ${encrypt('sk_test_cem_legacy')}, ${encrypt(legacySecret)}, 'USD')`;
  } else {
    await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency)
      VALUES (${wid}, ${acct}, 'complete', 'USD')`;
  }
  const service = (await sql`INSERT INTO services (workspace_id, name, duration_minutes, capacity, price)
    VALUES (${wid}, 'Free Consultation', 30, 1, 0) RETURNING id`).rows[0].id;
  const tier = (await sql`INSERT INTO memberships (workspace_id, name, price_cents, interval, stripe_price_id, active)
    VALUES (${wid}, 'Monthly Member', 4900, 'month', ${`price_cem_${label}_${S}`}, TRUE) RETURNING id, stripe_price_id`).rows[0];
  const pkg = (await sql`INSERT INTO packages (workspace_id, name, session_count, price, active, visibility)
    VALUES (${wid}, 'Ten Pack', 10, 450, TRUE, 'public') RETURNING id`).rows[0].id;
  const program = (await sql`INSERT INTO programs (workspace_id, title, price_cents, billing, status)
    VALUES (${wid}, 'Eight Week Plan', 29900, 'one_time', 'published') RETURNING id`).rows[0].id;
  let handle = null; let product = null;
  if (shop) {
    handle = `cem-shop-${label}-${S}`;
    await sql`UPDATE workspaces SET business_type = 'product' WHERE id = ${wid}`;
    await sql`INSERT INTO websites (workspace_id, handle, published_at) VALUES (${wid}, ${handle}, NOW())`;
    product = (await sql`INSERT INTO products (workspace_id, name, price, track_stock, stock_qty, active)
      VALUES (${wid}, 'Vanilla Candle', 24.00, TRUE, 10, TRUE) RETURNING id`).rows[0].id;
  }
  return { uid, wid, slug, acct, service, tier, pkg, program, handle, product, cookie: `ivy_session=${signSession(uid)}` };
}
// A client on file the way an owner (or an import) stored them, capitals and all.
const mkClient = async (wid, name, email, { daysAgo = 0 } = {}) => (await sql`
  INSERT INTO clients (workspace_id, name, email, stage, created_at)
  VALUES (${wid}, ${name}, ${email}, 'active', NOW() - (${daysAgo}::int * INTERVAL '1 day')) RETURNING id`).rows[0].id;
const rowsFor = (wid, email) => sql`SELECT id, email FROM clients WHERE workspace_id = ${wid} AND LOWER(email) = ${email.toLowerCase()} ORDER BY created_at`.then((r) => r.rows);
const dayOut = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function run() {
  await ensureSchemaApplied();
  await sql`TRUNCATE rate_limits`;
  try {
    const A = await mkBiz('alpha', { shop: true });
    const B = await mkBiz('beta');
    const stored = `CEM-Jane-${S}@Example.com`;       // as the owner has her
    const typed = stored.toLowerCase();               // as she types it
    const jane = await mkClient(A.wid, 'Jane Caps', stored);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the shared rule');
    assert((await findClientByEmail(A.wid, typed))?.id === jane, 'a client stored with capitals is found by the lowercase address');
    assert((await findClientByEmail(A.wid, `  ${stored.toUpperCase()}  `))?.id === jane, 'and by any other spelling, spaces trimmed');
    assert(await findClientByEmail(B.wid, typed) === null, "another business's client is never found");
    assert(await findClientByEmail(A.wid, '') === null && await findClientByEmail(A.wid, null) === null && await findClientByEmail(null, typed) === null, 'no address or no business: nobody');
    assert(await findClientByEmail(A.wid, `%${S}@example.com`) === null && await findClientByEmail(A.wid, `cem-jane-${S}@example.co`) === null, 'the whole address must match, not a part of it');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the public booking form');
    let r = await call(publicBooking, mkReq({ query: { slug: A.slug }, body: { serviceId: A.service, clientName: 'Jane Caps', clientEmail: typed, smsConsent: false, date: dayOut(5), startMin: 600, endMin: 630 } }));
    assert([200, 201].includes(r.statusCode), `the booking is taken (${r.statusCode} ${JSON.stringify(r.body).slice(0, 120)})`);
    let bk = (await sql`SELECT client_id FROM bookings WHERE workspace_id = ${A.wid} AND date = ${dayOut(5)} AND start_min = 600`).rows[0];
    assert(bk?.client_id === jane, 'it is on the client the owner already has');
    assert((await rowsFor(A.wid, typed)).length === 1, 'no second client record was made');
    assert((await rowsFor(A.wid, typed))[0].email === stored, 'her address is left the way the owner stored it');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] a booking the owner adds by hand');
    r = await call(ownerBookings, mkReq({ cookie: A.cookie, body: { clientName: 'Jane Caps', clientEmail: typed, date: dayOut(6), startMin: 660, endMin: 690 } }));
    assert([200, 201].includes(r.statusCode), `the booking is saved (${r.statusCode} ${JSON.stringify(r.body).slice(0, 120)})`);
    bk = (await sql`SELECT client_id FROM bookings WHERE workspace_id = ${A.wid} AND date = ${dayOut(6)} AND start_min = 660`).rows[0];
    assert(bk?.client_id === jane && (await rowsFor(A.wid, typed)).length === 1, 'on the same client, with no duplicate');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] the owner looks a client up by email');
    r = await call(clientsHandler, mkReq({ method: 'GET', cookie: A.cookie, query: { email: typed } }));
    assert(r.statusCode === 200 && r.body?.clients?.length === 1 && r.body.clients[0].id === jane, `found (${r.statusCode}, ${r.body?.clients?.length} result)`);
    r = await call(clientsHandler, mkReq({ method: 'GET', cookie: B.cookie, query: { email: typed } }));
    assert(r.statusCode === 200 && r.body?.clients?.length === 0, 'another business looking the same address up finds nobody');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] the shop checkout');
    r = await call(shopCheckout, mkReq({ query: { handle: A.handle }, body: { items: [{ productId: A.product, qty: 1 }], customer: { name: 'Jane Caps', email: typed } } }));
    assert(r.statusCode === 200, `checkout opens (${r.statusCode} ${JSON.stringify(r.body).slice(0, 120)})`);
    const order = (await sql`SELECT client_id FROM orders WHERE workspace_id = ${A.wid} ORDER BY created_at DESC LIMIT 1`).rows[0];
    assert(order?.client_id === jane && (await rowsFor(A.wid, typed)).length === 1, 'the order is on her record, with no duplicate');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[6] a membership paid on the payment page (the webhook finds her by email)');
    const lSecret = `whsec_cem_${S}`;
    const L = await mkBiz('legacy', { legacySecret: lSecret });
    const lStored = `CEM-Lee-${S}@Example.com`;
    const lee = await mkClient(L.wid, 'Lee Caps', lStored);
    r = await fireLegacy('checkout.session.completed', {
      id: `cs_cem_mem_${S}`, mode: 'subscription', payment_status: 'paid', subscription: `sub_cem_mem_${S}`, customer: `cus_cem_lee_${S}`,
      customer_details: { email: lStored.toLowerCase(), name: 'Lee Caps' },
      metadata: { workspace_id: L.wid, membership_id: L.tier.id, purpose: 'membership' },
    }, L.wid, lSecret);
    const lm = (await sql`SELECT client_id FROM client_memberships WHERE stripe_subscription_id = ${`sub_cem_mem_${S}`}`).rows;
    assert(r.statusCode === 200 && lm.length === 1 && lm[0].client_id === lee, `the membership lands on the client already on file (${r.statusCode} ${JSON.stringify(r.body).slice(0, 100)})`);
    assert((await rowsFor(L.wid, lStored)).length === 1, 'no second client record was made');

    // ════════════════════════════════════════════════════════════════
    console.log("\n[7] a subscription started from the provider's dashboard");
    const dStored = `CEM-Dana-${S}@Example.com`;
    const dana = await mkClient(A.wid, 'Dana Caps', dStored);
    dashCustomers.set(`cus_cem_dana_${S}`, { email: dStored.toLowerCase(), name: 'Dana Caps' });
    const outcome = await applySubscriptionState({
      workspaceId: A.wid,
      sub: { id: `sub_cem_dash_${S}`, status: 'active', customer: `cus_cem_dana_${S}`, items: { data: [{ price: { id: A.tier.stripe_price_id } }] }, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 },
      stripeContext: { secretKey: 'sk_test_cem', stripeAccount: A.acct },
    });
    const dm = (await sql`SELECT client_id FROM client_memberships WHERE stripe_subscription_id = ${`sub_cem_dash_${S}`}`).rows;
    assert(dm.length === 1 && dm[0].client_id === dana, `it is linked to the client already on file (${outcome})`);
    assert((await rowsFor(A.wid, dStored)).length === 1 && (await sql`SELECT stripe_customer_id FROM clients WHERE id = ${dana}`).rows[0].stripe_customer_id === `cus_cem_dana_${S}`, 'no duplicate, and her record now carries that customer');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[8] joining a group chat by invite link');
    const gStored = `CEM-Gus-${S}@Example.com`;
    const gus = await mkClient(A.wid, 'Gus Caps', gStored);
    const host = await mkClient(A.wid, 'Host', `cem-host-${S}@example.com`);
    r = await call(groupsList, mkReq({ cookie: A.cookie, body: { name: 'Run Club', mode: 'open', clientIds: [host] } }));
    const gid = r.body?.group?.id;
    r = await call(groupInvites, mkReq({ cookie: A.cookie, query: { id: gid }, body: { maxUses: 5, expiresInHours: 24 } }));
    const token = r.body?.invite?.token;
    assert(!!gid && !!token, 'a group and an invite link exist');
    const gusUser = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${gStored.toLowerCase()}, 'x', 'Gus Caps', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    users.push(gusUser);
    r = await call(acceptInvite, mkReq({ cookie: `ivy_session=${signSession(gusUser)}`, body: { token } }));
    assert(r.statusCode === 200 && r.body?.groupId === gid, `the invite is accepted (${r.statusCode} ${JSON.stringify(r.body).slice(0, 100)})`);
    const joined = (await sql`SELECT client_id FROM group_thread_members WHERE thread_id = ${gid} AND left_at IS NULL AND client_id <> ${host}`).rows;
    assert(joined.length === 1 && joined[0].client_id === gus && (await rowsFor(A.wid, gStored)).length === 1, 'he joins as the client already on file, not as a new one');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[9] a business that already has two records for one address');
    // Older record with capitals, newer one all lowercase: the lowercase one
    // is the record an exact match used to find, so it stays the answer.
    const kStored = `CEM-Kit-${S}@Example.com`; const kTyped = kStored.toLowerCase();
    const kitCaps = await mkClient(A.wid, 'Kit (capitals, older)', kStored, { daysAgo: 30 });
    const kitLower = await mkClient(A.wid, 'Kit (lowercase, newer)', kTyped, { daysAgo: 1 });
    assert(kitCaps !== kitLower && (await rowsFor(A.wid, kTyped)).length === 2, 'two records for the same address');
    const picks = {};
    for (const spelling of [kTyped, kStored, kStored.toUpperCase()]) picks[spelling] = (await findClientByEmail(A.wid, spelling))?.id;
    assert(Object.values(picks).every((id) => id === kitLower), 'the rule gives the same record whichever spelling it is handed');
    const flows = [
      ['membership', membershipCheckout, { slug: A.slug, membershipId: A.tier.id }],
      ['package', packageCheckout, { slug: A.slug, packageId: A.pkg }],
      ['program', programCheckout, { programId: A.program }],
    ];
    const landed = [];
    for (const [label, handler, ids] of flows) {
      sessions.length = 0;
      r = await call(handler, mkReq({ body: { ...ids, name: 'Kit', email: kTyped } }));
      assert(r.statusCode === 200 && !!lastSessionClient(), `${label} checkout opens (${r.statusCode} ${JSON.stringify(r.body).slice(0, 100)})`);
      landed.push(lastSessionClient());
    }
    assert(landed.every((id) => id === kitLower), `all three checkouts name the same client (${new Set(landed).size} distinct)`);
    r = await call(publicBooking, mkReq({ query: { slug: A.slug }, body: { serviceId: A.service, clientName: 'Kit', clientEmail: kTyped, smsConsent: false, date: dayOut(7), startMin: 720, endMin: 750 } }));
    bk = (await sql`SELECT client_id FROM bookings WHERE workspace_id = ${A.wid} AND date = ${dayOut(7)} AND start_min = 720`).rows[0];
    assert([200, 201].includes(r.statusCode) && bk?.client_id === kitLower, 'so does the public booking form');
    r = await call(clientsHandler, mkReq({ method: 'GET', cookie: A.cookie, query: { email: kTyped } }));
    assert(r.body?.clients?.[0]?.id === kitLower, "and the owner's lookup");
    assert((await rowsFor(A.wid, kTyped)).length === 2, 'no third record is made');

    // Neither record is all lowercase: the oldest wins, every time.
    const mA = `CEM-Mo-${S}@Example.com`; const mB = `Cem-Mo-${S}@EXAMPLE.com`;
    const moOld = await mkClient(A.wid, 'Mo (older)', mA, { daysAgo: 20 });
    await mkClient(A.wid, 'Mo (newer)', mB, { daysAgo: 2 });
    const moPicks = [];
    for (const [, handler, ids] of flows) {
      sessions.length = 0;
      await call(handler, mkReq({ body: { ...ids, name: 'Mo', email: mA.toLowerCase() } }));
      moPicks.push(lastSessionClient());
    }
    assert(moPicks.every((id) => id === moOld) && (await findClientByEmail(A.wid, mB))?.id === moOld, 'with no lowercase record, every checkout lands on the oldest one');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[10] the lookups cannot quietly go back to an exact match');
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const code = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const rel of ['api/memberships/checkout.js', 'api/packages/checkout.js', 'api/programs/checkout.js', 'api/calendar/public/[slug].js',
      'api/calendar/bookings.js', 'api/site/[handle]/checkout.js', 'api/webhooks/stripe/[workspaceId].js', 'api/_lib/memberships.js', 'api/me/groups/accept-invite.js']) {
      const src = code(rel);
      // The four public checkouts now reach the shared rule through
      // checkoutClient (api/_lib/checkoutClients.js), which calls it.
      const viaCheckoutClient = /checkoutClient\(/.test(src) && /findClientByEmail\(/.test(code('api/_lib/checkoutClients.js'));
      assert((/findClientByEmail\(/.test(src) || viaCheckoutClient) && !/FROM clients[^`]*?\bAND email = \$\{/.test(src), `${rel}: finds the client through the shared rule`);
    }
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
