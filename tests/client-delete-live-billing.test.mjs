// A client who is still being charged cannot be deleted, one at a time or in bulk.
//
// Deleting a client removes their membership and program enrolment rows by
// cascade. If one of those is a live subscription, the payment provider
// keeps charging the person while Ivy has no record of it and nobody can
// cancel it from the app.
//
// The single delete refused a client with a card-billed membership. The
// bulk delete had no check at all, and neither looked at PayPal-billed
// memberships or program subscriptions.
//
//   [1] bulk delete: refused as a whole when any selected client is still
//       billing (card membership, PayPal membership, program subscription),
//       and nothing is deleted
//   [2] bulk delete still works for clients with nothing live
//   [3] single delete: now also refuses PayPal memberships and program
//       subscriptions, and still allows everyone else
//   [4] another business's clients are never touched or counted
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/client-delete-live-billing.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { clientsStillBilling } from '../api/_lib/clientLiveBilling.js';
import bulkHandler from '../api/clients/bulk.js';
import clientHandler from '../api/clients/[id].js';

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
const req = ({ method = 'POST', cookie, query = {}, body = {} } = {}) => ({ method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': '198.24.0.9', cookie } });
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }

const users = [];
async function mkBiz(label) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`cdl-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(u);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  return { wid, cookie: `ivy_session=${signSession(u)}` };
}
let n = 0;
const mkClient = (biz, name) => sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${biz.wid}, ${name}, ${`cdl-c${++n}-${S}@example.com`}, 'active') RETURNING id`.then((r) => r.rows[0].id);
const membership = (biz, clientId, { status = 'active', stripe = null, paypal = null } = {}) => sql`
  INSERT INTO client_memberships (workspace_id, client_id, membership_name, price_cents, interval, status, stripe_subscription_id, paypal_subscription_id, provider)
  VALUES (${biz.wid}, ${clientId}, 'Gold', 4900, 'month', ${status}, ${stripe}, ${paypal}, ${paypal ? 'paypal' : 'stripe'})`;
async function programSub(biz, clientId, { status = 'active', sub = null } = {}) {
  const pid = (await sql`INSERT INTO programs (workspace_id, title, price_cents, billing, status) VALUES (${biz.wid}, 'Coaching', 9900, 'month', 'published') RETURNING id`).rows[0].id;
  await sql`INSERT INTO program_enrollments (program_id, workspace_id, client_id, source, status, price_cents, billing, stripe_subscription_id)
    VALUES (${pid}, ${biz.wid}, ${clientId}, ${sub ? 'subscription' : 'manual'}, ${status}, 9900, 'month', ${sub})`;
}
const exists = async (ids) => (await sql.query('SELECT COUNT(*)::int AS n FROM clients WHERE id = ANY($1::uuid[])', [ids])).rows[0].n;
const bulkDelete = (biz, ids) => call(bulkHandler, req({ cookie: biz.cookie, body: { action: 'delete', ids } }));
const del = (biz, id) => call(clientHandler, req({ method: 'DELETE', cookie: biz.cookie, query: { id } }));

async function run() {
  await ensureSchemaApplied();
  try {
    const A = await mkBiz('a');
    const B = await mkBiz('b');
    const plain = await mkClient(A, 'Plain');
    const plain2 = await mkClient(A, 'Plain Two');
    const cardMember = await mkClient(A, 'Card Member');
    const paypalMember = await mkClient(A, 'PayPal Member');
    const programMember = await mkClient(A, 'Program Subscriber');
    const pastDue = await mkClient(A, 'Past Due Member');
    const former = await mkClient(A, 'Former Member');
    const manual = await mkClient(A, 'Added By Hand');
    await membership(A, cardMember, { stripe: `sub_card_${S}` });
    await membership(A, paypalMember, { paypal: `I-PAYPAL${S}` });
    await programSub(A, programMember, { sub: `sub_prog_${S}` });
    await membership(A, pastDue, { status: 'past_due', stripe: `sub_pd_${S}` });
    await membership(A, former, { status: 'cancelled', stripe: `sub_old_${S}` });
    await membership(A, manual, {});                       // a membership the owner granted, billed by nobody
    await programSub(A, manual, { sub: null });            // and a program they were added to by hand

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] bulk delete with someone still billing');
    for (const [who, id] of [['a card-billed membership', cardMember], ['a PayPal-billed membership', paypalMember], ['a program subscription', programMember], ['a membership that is past due', pastDue]]) {
      const r = await bulkDelete(A, [plain, id]);
      assert(r.statusCode === 400 && r.body?.code === 'clients_still_billing' && await exists([plain, id]) === 2, `${who}: refused, and nobody in the selection is deleted (${r.statusCode})`);
    }
    let r = await bulkDelete(A, [plain, cardMember, paypalMember, programMember, plain2]);
    assert(r.statusCode === 400 && r.body.blocked.length === 3 && [cardMember, paypalMember, programMember].every((id) => r.body.blocked.includes(id)), 'the answer says which clients are in the way');
    assert(/^3 of these clients have /.test(r.body.error) && /nothing was deleted/.test(r.body.error) && !/[—–]/.test(r.body.error) && !/stripe|paypal/i.test(r.body.error), `in plain words (${r.body.error})`);
    assert((await sql`SELECT COUNT(*)::int AS n FROM client_memberships WHERE workspace_id = ${A.wid}`).rows[0].n === 5, 'every membership record is still there');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] bulk delete with nothing live');
    r = await bulkDelete(A, [plain, former, manual]);
    assert(r.statusCode === 200 && r.body?.affected === 3 && await exists([plain, former, manual]) === 0, `a plain client, a former member and one added by hand are deleted (${r.statusCode})`);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] single delete');
    r = await del(A, cardMember);
    assert(r.statusCode === 400 && /active membership that's still billing/.test(r.body?.error || ''), 'a card-billed membership is refused, as before');
    r = await del(A, paypalMember);
    assert(r.statusCode === 400 && /membership/.test(r.body?.error || '') && await exists([paypalMember]) === 1, 'a PayPal-billed membership is now refused too');
    r = await del(A, programMember);
    assert(r.statusCode === 400 && /program subscription that's still billing/.test(r.body?.error || '') && await exists([programMember]) === 1, 'so is a program subscription');
    r = await del(A, plain2);
    assert(r.statusCode === 204 && await exists([plain2]) === 0, `a client with nothing live is deleted (${r.statusCode})`);
    await sql`UPDATE client_memberships SET status = 'cancelled' WHERE client_id = ${cardMember}`;
    r = await del(A, cardMember);
    assert(r.statusCode === 204, 'once the membership is cancelled, the client can be deleted');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] another business');
    const theirs = await mkClient(B, 'Their Member');
    await membership(B, theirs, { stripe: `sub_b_${S}` });
    assert((await clientsStillBilling(A.wid, [theirs])).length === 0, "another business's member is not counted against this one");
    const mine = await mkClient(A, 'Mine');
    r = await bulkDelete(A, [mine, theirs]);
    assert(r.statusCode === 200 && r.body.affected === 1 && await exists([theirs]) === 1, "a selection that names another business's client deletes only this business's own");
    assert((await clientsStillBilling(A.wid, [])).length === 0 && (await clientsStillBilling(null, [mine])).length === 0, 'an empty question has an empty answer');
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
