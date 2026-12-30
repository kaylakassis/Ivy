// A business cannot move a member to a dearer plan without the member.
//
// POST /api/memberships/change-plan swapped the price on the member's
// subscription at once, whatever the new plan cost: a business could raise
// what a member's saved card is charged, and the member found out from
// their bank statement. Now a plan that costs the same or less on the same
// billing period is applied directly; one that could charge the card more
// (a higher price, or a different billing period) is emailed to the member
// and applied only when they agree from that link.
//
//   [1] a dearer plan: nothing is changed at Stripe, the member is emailed
//   [2] a different billing period counts as "could charge more"
//   [3] the same price or less, same period: applied at once, as before
//   [4] the member's link shows the change; a wrong link shows nothing
//   [5] the member declines: nothing changes, the link is used up
//   [6] the member agrees: the price is swapped, once, even on two taps
//   [7] no email on file: refused, nothing left waiting
//   [8] another business's owner cannot see or use any of it
//
// Run: node --import ./tests/bootstrap.mjs ./tests/membership-plan-change-consent.test.mjs
process.env.STRIPE_SECRET_KEY = 'sk_test_plan_consent';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { outbound } from './_lib/outbound.mjs';
import changePlan from '../api/memberships/change-plan.js';
import membersHandler from '../api/memberships/members.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// Stripe: reads of a subscription, and the price swaps asked for.
const swaps = [];
outbound.answer('api.stripe.com', (url, init) => {
  const method = String(init.method || 'GET').toUpperCase();
  const m = url.pathname.match(/^\/v1\/subscriptions\/([^/]+)$/);
  if (m && method === 'GET') return { body: { id: m[1], status: 'active', metadata: {}, items: { data: [{ id: `si_${m[1]}`, price: { id: 'price_now' } }] } } };
  if (m && method === 'POST') {
    const p = new URLSearchParams(String(init.body || ''));
    swaps.push({ sub: m[1], price: p.get('items[0][price]'), item: p.get('items[0][id]') });
    return { body: { id: m[1] } };
  }
  return { body: {} };
});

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
const base = () => ({ 'content-type': 'application/json', origin: 'https://www.joinivy.ai', host: 'www.joinivy.ai', 'x-forwarded-for': `198.18.30.${(ipN++ % 250) + 1}` });
async function owner(handler, cookie, body, method = 'POST') {
  const res = mkRes();
  await handler({ method, url: '/t', query: {}, body, headers: { ...base(), cookie } }, res);
  return res;
}
// The member's page. Loaded on demand: the endpoint does not exist before the fix.
let memberHandler = null;
async function member(method, token, body = {}) {
  if (!memberHandler) {
    try { memberHandler = (await import('../api/membership-change/[token].js')).default; } catch { memberHandler = async (_q, r) => r.status(404).json({ error: 'no such endpoint' }); }
  }
  const res = mkRes();
  await memberHandler({ method, url: '/t', query: { token }, body, headers: base() }, res);
  return res;
}
const linkIn = (mail) => decodeURIComponent((String(mail?.html || '').match(/\/invoice\/plan-change\/([A-Za-z0-9_%-]+)/) || [])[1] || '');

async function run() {
  await ensureSchemaApplied();
  const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const mkBiz = async (label) => {
    const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${`pcc-${label}-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
      VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
    await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${`pcc-${label}-${S}`})`;
    await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency)
      VALUES (${wid}, ${`acct_pcc_${label}_${S}`}, 'complete', 'USD')`;
    const tier = async (name, cents, interval = 'month') => (await sql`INSERT INTO memberships (workspace_id, name, price_cents, interval, active, stripe_price_id)
      VALUES (${wid}, ${name}, ${cents}, ${interval}, TRUE, ${`price_${name.toLowerCase()}_${label}`}) RETURNING id`).rows[0].id;
    return { uid, wid, cookie: `ivy_session=${signSession(uid)}`, tier };
  };
  const A = await mkBiz('a');
  const silver = await A.tier('Silver', 2000);
  const bronze = await A.tier('Bronze', 1000);
  const gold = await A.tier('Gold', 5000);
  const same = await A.tier('Twin', 2000);
  const yearly = await A.tier('Yearly', 12000, 'year');
  let n = 0;
  const mkMember = async (email) => {
    const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${A.wid}, 'Morgan Member', ${email}, 'active') RETURNING id`).rows[0].id;
    const sub = `sub_pcc_${S}_${++n}`;
    const id = (await sql`INSERT INTO client_memberships (workspace_id, client_id, membership_id, membership_name, price_cents, interval, stripe_subscription_id, status)
      VALUES (${A.wid}, ${cid}, ${silver}, 'Silver', 2000, 'month', ${sub}, 'active') RETURNING id`).rows[0].id;
    return { id, sub, email };
  };
  const pending = async (id) => (await sql`SELECT pending_membership_id, pending_change_token_hash FROM client_memberships WHERE id = ${id}`).rows[0];
  const mailTo = (addr) => outbound.emails.filter((m) => m.to.includes(addr));
  const swapsFor = (sub) => swaps.filter((s) => s.sub === sub);

  console.log('\n[1] the business picks a dearer plan');
  const m1 = await mkMember(`pcc-m1-${S}@example.com`);
  let r = await owner(changePlan, A.cookie, { clientMembershipId: m1.id, newMembershipId: gold });
  assert(swapsFor(m1.sub).length === 0, `the price on the member's subscription was NOT changed (${swapsFor(m1.sub).length} swaps)`);
  assert(r.statusCode === 200 && r.body?.pending === true && r.body?.changed === false, `the owner is told it is waiting for the member (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(!/[—–]/.test(r.body?.message || ''), 'no em or en dash in the message');
  const mail = mailTo(m1.email)[0];
  const token = linkIn(mail);
  assert(!!mail && token.length >= 16, 'the member is emailed a link');
  assert(/Silver/.test(mail?.html || '') && /Gold/.test(mail?.html || '') && /\$50\.00 every month/.test(mail?.html || '') && !/[—–]/.test(`${mail?.subject}${mail?.html}`), 'the email names both plans and the new price, in plain words');
  r = await owner(membersHandler, A.cookie, undefined, 'GET');
  assert(r.body?.members?.find((x) => x.id === m1.id)?.pendingChange?.name === 'Gold', 'the owner\'s member list shows it is waiting');

  console.log('\n[2] a different billing period');
  const m2 = await mkMember(`pcc-m2-${S}@example.com`);
  r = await owner(changePlan, A.cookie, { clientMembershipId: m2.id, newMembershipId: yearly });
  assert(swapsFor(m2.sub).length === 0 && r.body?.pending === true && mailTo(m2.email).length === 1, `cheaper per month but billed $120 now: the member is asked (${JSON.stringify(r.body)})`);

  console.log('\n[3] the same price or less, same billing period');
  const m3 = await mkMember(`pcc-m3-${S}@example.com`);
  r = await owner(changePlan, A.cookie, { clientMembershipId: m3.id, newMembershipId: bronze });
  assert(r.statusCode === 200 && r.body?.changed === true && swapsFor(m3.sub).length === 1 && swapsFor(m3.sub)[0].price === 'price_bronze_a', `a cheaper plan is applied at once (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(mailTo(m3.email).length === 0, 'with no email asking anything');
  await sql`UPDATE client_memberships SET membership_id = ${silver} WHERE id = ${m3.id}`;
  r = await owner(changePlan, A.cookie, { clientMembershipId: m3.id, newMembershipId: same });
  assert(r.body?.changed === true && swapsFor(m3.sub).length === 2, 'so is one at the same price');

  console.log('\n[4] the member opens the link');
  r = await member('GET', token);
  assert(r.statusCode === 200 && r.body?.change?.current?.name === 'Silver' && r.body.change.current.priceCents === 2000
    && r.body.change.next?.name === 'Gold' && r.body.change.next.priceCents === 5000 && r.body.change.business?.name === 'a Studio',
    `it shows the plan now, the new plan and who is asking (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(!/sub_|price_|acct_/.test(JSON.stringify(r.body)), 'no payment ids in what the page gets');
  r = await member('GET', 'x'.repeat(43));
  assert(r.statusCode === 404, `a made-up link shows nothing (${r.statusCode})`);
  r = await member('POST', 'x'.repeat(43), { action: 'accept' });
  assert(r.statusCode === 404 && swapsFor(m1.sub).length === 0, 'and changes nothing');

  console.log('\n[5] the member says no');
  const token2 = linkIn(mailTo(m2.email)[0]);
  r = await member('POST', token2, { action: 'decline' });
  assert(r.statusCode === 200 && r.body?.declined === true && swapsFor(m2.sub).length === 0, `nothing changes (${r.statusCode} ${JSON.stringify(r.body)})`);
  const p2 = await pending(m2.id);
  assert(p2.pending_membership_id === null && p2.pending_change_token_hash === null, 'the request is closed');
  r = await member('POST', token2, { action: 'accept' });
  assert(r.statusCode === 404 && swapsFor(m2.sub).length === 0, 'and the link cannot be used afterwards');

  console.log('\n[6] the member says yes');
  const [y1, y2] = await Promise.all([member('POST', token, { action: 'accept' }), member('POST', token, { action: 'accept' })]);
  const oks = [y1, y2].filter((x) => x.statusCode === 200 && x.body?.accepted === true).length;
  assert(oks === 1, `one of two taps at once is accepted (${y1.statusCode}, ${y2.statusCode})`);
  assert(swapsFor(m1.sub).length === 1 && swapsFor(m1.sub)[0].price === 'price_gold_a' && swapsFor(m1.sub)[0].item === `si_${m1.sub}`, `the price is swapped to Gold exactly once (${JSON.stringify(swapsFor(m1.sub))})`);
  const p1 = await pending(m1.id);
  assert(p1.pending_membership_id === null && p1.pending_change_token_hash === null, 'the request is closed');
  r = await member('GET', token);
  assert(r.statusCode === 404, 'the link no longer shows anything');
  // A link that has run out.
  const m6 = await mkMember(`pcc-m6-${S}@example.com`);
  await owner(changePlan, A.cookie, { clientMembershipId: m6.id, newMembershipId: gold });
  const token6 = linkIn(mailTo(m6.email)[0]);
  await sql`UPDATE client_memberships SET pending_change_at = NOW() - INTERVAL '15 days' WHERE id = ${m6.id}`;
  r = await member('POST', token6, { action: 'accept' });
  assert(r.statusCode === 404 && swapsFor(m6.sub).length === 0, `a link older than 14 days does nothing (${r.statusCode})`);
  // Asking again replaces the earlier link.
  await owner(changePlan, A.cookie, { clientMembershipId: m6.id, newMembershipId: gold });
  r = await member('POST', token6, { action: 'accept' });
  const token6b = linkIn(mailTo(m6.email)[1]);
  assert(r.statusCode === 404 && token6b && token6b !== token6 && (await member('GET', token6b)).statusCode === 200, 'asking again sends a new link and the old one stays dead');

  console.log('\n[7] no email on file');
  const cid7 = (await sql`INSERT INTO clients (workspace_id, name, stage) VALUES (${A.wid}, 'No Email', 'active') RETURNING id`).rows[0].id;
  const cm7 = (await sql`INSERT INTO client_memberships (workspace_id, client_id, membership_id, membership_name, price_cents, interval, stripe_subscription_id, status)
    VALUES (${A.wid}, ${cid7}, ${silver}, 'Silver', 2000, 'month', ${`sub_pcc_${S}_noemail`}, 'active') RETURNING id`).rows[0].id;
  r = await owner(changePlan, A.cookie, { clientMembershipId: cm7, newMembershipId: gold });
  assert(r.statusCode === 400 && /has to agree/.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `refused with the reason (${r.statusCode} ${r.body?.error})`);
  assert(swapsFor(`sub_pcc_${S}_noemail`).length === 0 && (await pending(cm7)).pending_membership_id === null, 'nothing changed and nothing left waiting');

  // A member with their own Ivy account is asked at THAT address, not the
  // one on the client record (which the business can edit).
  const acct = `pcc-own-account-${S}@example.com`;
  const memberUid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${acct}, 'x', 'Morgan', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const m7 = await mkMember(`pcc-edited-by-business-${S}@example.com`);
  await sql`UPDATE clients SET user_id = ${memberUid} WHERE id = (SELECT client_id FROM client_memberships WHERE id = ${m7.id})`;
  r = await owner(changePlan, A.cookie, { clientMembershipId: m7.id, newMembershipId: gold });
  assert(r.body?.pending === true && mailTo(acct).length === 1 && mailTo(m7.email).length === 0, 'a member with an Ivy account is asked at their account address, not the one on the client record');

  console.log('\n[8] another business');
  const B = await mkBiz('b');
  const before = swaps.length;
  r = await owner(changePlan, B.cookie, { clientMembershipId: m6.id, newMembershipId: bronze });
  assert(r.statusCode === 404 && swaps.length === before, `cannot change this member's plan (${r.statusCode})`);
  r = await owner(membersHandler, B.cookie, undefined, 'GET');
  assert((r.body?.members || []).length === 0, 'and sees none of these members');

  await sql`DELETE FROM workspaces WHERE id IN (${A.wid}, ${B.wid})`;
  await sql`DELETE FROM users WHERE id IN (${A.uid}, ${B.uid}, ${memberUid})`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
