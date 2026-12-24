// A payment event is not lost when the function handling it is stopped part way.
//
// Each webhook writes a claim for the event BEFORE doing the work, so a
// second delivery of the same event is answered "already handled". A
// handler that throws releases its claim. But a function the platform
// stops part way (its time limit, a crash, a deploy) never reaches that
// code: the claim stayed, every retry from the payment provider was
// answered "already handled", and the event was gone. A payment the
// client made never showed up.
//
// A claim is now only complete once the handler has returned.
//
//   [1] a normal delivery: handled once, the claim is stamped complete,
//       and a repeat is answered "already handled" without redoing it
//   [2] the function was stopped part way (a claim that never completed):
//       a retry a moment later is NOT told "already handled"; it is asked
//       to come back, and once the first run cannot still be going the
//       next retry does the work
//   [3] the same through the real Square webhook: a deposit payment whose
//       first delivery died is recorded by the retry
//   [4] a handler that throws still releases its claim, so the retry runs
//   [5] every webhook is wrapped, and claims that existed before this
//       change count as handled
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/webhook-claim-takeover.test.mjs
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
process.env.SQUARE_WEBHOOK_SIGNATURE_KEY = 'sq_takeover_key';
process.env.APP_URL = 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import {
  markProcessed, releaseProcessed, withEventClaims, EventInFlightError, TAKEOVER_AFTER_MINUTES,
} from '../api/_lib/webhookDedup.js';
import squareWebhook from '../api/webhooks/square/[workspaceId].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
const claim = (provider, id) => sql`SELECT processed_at, completed_at FROM webhook_event_dedup WHERE provider = ${provider} AND event_id = ${id}`.then((r) => r.rows[0] || null);
const age = (provider, id, minutes) => sql`UPDATE webhook_event_dedup SET processed_at = NOW() - (${String(minutes)} || ' minutes')::interval WHERE provider = ${provider} AND event_id = ${id}`;

// A stand-in webhook built the way the real ones are: claim, work, answer;
// release on a throw. `work` is what the event causes.
let worked = 0;
function webhook({ dieMidway = false, throwMidway = false } = {}) {
  return withEventClaims(async (req, res) => {
    let claimed = null;
    try {
      if (!await markProcessed('test-provider', req.eventId)) { res.statusCode = 200; res.body = { deduped: true }; return; }
      claimed = req.eventId;
      if (dieMidway) return new Promise(() => {});          // the platform stops the function: it never returns
      if (throwMidway) throw new Error('database blip');
      worked++;
      res.statusCode = 200; res.body = { handled: true };
    } catch (err) {
      if (claimed) await releaseProcessed('test-provider', claimed);
      res.statusCode = err.status || 500; res.body = { error: err.message, code: err.code };
    }
  });
}
async function deliver(hook, eventId) { const res = { statusCode: 0, body: null }; await hook({ eventId }, res); return res; }
// A delivery whose function is stopped: start it, give it time to claim, walk away.
async function deliverAndDie(eventId) { deliver(webhook({ dieMidway: true }), eventId); await new Promise((r) => setTimeout(r, 300)); }

const users = [];
async function run() {
  await ensureSchemaApplied();
  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] a normal delivery');
    const e1 = `evt_ok_${S}`;
    let r = await deliver(webhook(), e1);
    assert(r.statusCode === 200 && r.body.handled === true && worked === 1, 'the event is handled');
    assert(!!(await claim('test-provider', e1))?.completed_at, 'and its claim is stamped complete once the handler has returned');
    r = await deliver(webhook(), e1);
    assert(r.statusCode === 200 && r.body.deduped === true && worked === 1, 'a repeat is answered "already handled" and nothing is done twice');
    await age('test-provider', e1, 600);
    r = await deliver(webhook(), e1);
    assert(r.body.deduped === true && worked === 1, 'however old it gets, a completed event is never redone');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the function is stopped part way');
    const e2 = `evt_died_${S}`;
    await deliverAndDie(e2);
    const held = await claim('test-provider', e2);
    assert(!!held && held.completed_at === null && worked === 1, 'the claim exists but never completed, and the work was not done');
    r = await deliver(webhook(), e2);
    assert(r.statusCode === 503 && r.body.code === 'event_in_flight' && worked === 1, `a retry a moment later is asked to come back, not told "already handled" (${r.statusCode})`);
    await age('test-provider', e2, TAKEOVER_AFTER_MINUTES - 1);
    r = await deliver(webhook(), e2);
    assert(r.statusCode === 503 && worked === 1, 'still so while the first run could conceivably be going');
    await age('test-provider', e2, TAKEOVER_AFTER_MINUTES + 1);
    const [a, b] = await Promise.all([deliver(webhook(), e2), deliver(webhook(), e2)]);
    assert(worked === 2 && [a, b].filter((x) => x.body.handled).length === 1, `after that, a retry does the work, and two retries at once do it only once (${a.statusCode}, ${b.statusCode})`);
    assert(!!(await claim('test-provider', e2)).completed_at, 'and the event is now complete');
    r = await deliver(webhook(), e2);
    assert(r.body.deduped === true && worked === 2, 'later repeats are "already handled"');
    assert(TAKEOVER_AFTER_MINUTES * 60 > 300, 'the wait is longer than any webhook function is allowed to run');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] a handler that throws');
    const e4 = `evt_throw_${S}`;
    r = await deliver(webhook({ throwMidway: true }), e4);
    assert(r.statusCode === 500 && (await claim('test-provider', e4)) === null, 'releases its claim, as before');
    r = await deliver(webhook(), e4);
    assert(r.body.handled === true && worked === 3, 'so the very next retry runs');
    assert(new EventInFlightError('p', 'e').status === 503, 'a held event is answered with a "try again" status');
    assert(await markProcessed('test-provider', null) === true, 'an event with no id is let through, as before');
    const outside = `evt_outside_${S}`;
    assert(await markProcessed('test-provider', outside) === true && !!(await claim('test-provider', outside)).completed_at && await markProcessed('test-provider', outside) === false,
      'a claim taken outside a webhook is complete at once (nobody would stamp it later)');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] the real Square webhook: a deposit payment whose first delivery died');
    const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${`wct-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    users.push(u);
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
      VALUES (${u}, 'Takeover Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
    await sql`INSERT INTO finance_settings (workspace_id, square_merchant_id, square_location_id, payment_provider) VALUES (${wid}, ${`MERCHANT_${S}`}, 'LOC1', 'square')`;
    const svc = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, visibility) VALUES (${wid}, 'Session', 100, 60, 'public') RETURNING id`).rows[0].id;
    const order = `ORDER_WCT_${S}`;
    const booking = (await sql`INSERT INTO bookings (workspace_id, service_id, client_name, client_email, date, start_min, end_min, deposit_required, deposit_payment_intent)
      VALUES (${wid}, ${svc}, 'Casey Client', ${`wct-client-${S}@example.com`}, CURRENT_DATE + 14, 600, 660, 25, ${order}) RETURNING id`).rows[0].id;
    const eventId = `sq_evt_wct_${S}`;
    const squareSays = async () => {
      const raw = JSON.stringify({ event_id: eventId, type: 'payment.updated', data: { object: { payment: { id: 'sqpay_wct', order_id: order, status: 'COMPLETED', amount_money: { amount: 2500, currency: 'USD' } } } } });
      const sig = crypto.createHmac('sha256', process.env.SQUARE_WEBHOOK_SIGNATURE_KEY).update(`https://www.joinivy.ai/api/webhooks/square/${wid}` + raw).digest('base64');
      const res = { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader() {}, getHeader() {}, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
      await squareWebhook({ method: 'POST', url: `/api/webhooks/square/${wid}`, query: { workspaceId: wid }, body: raw, headers: { 'x-square-hmacsha256-signature': sig, 'content-type': 'application/json' } }, res);
      return res;
    };
    // The first delivery claimed the event and was then stopped: exactly the row it leaves behind.
    await sql`INSERT INTO webhook_event_dedup (provider, event_id, workspace_id, completed_at) VALUES ('square', ${eventId}, ${wid}, NULL)`;
    const paidAt = () => sql`SELECT deposit_paid_at FROM bookings WHERE id = ${booking}`.then((x) => x.rows[0].deposit_paid_at);
    r = await squareSays();
    assert(r.statusCode >= 500 && await paidAt() === null, `Square's first retry is asked to come back (${r.statusCode}); it used to get "already handled" and stop`);
    await age('square', eventId, TAKEOVER_AFTER_MINUTES + 1);
    r = await squareSays();
    assert(r.statusCode === 200 && !!(await paidAt()), 'its next retry records the deposit the client paid');
    r = await squareSays();
    assert(r.statusCode === 200 && r.body?.deduped === true, 'and after that the event is "already handled"');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] every webhook, and claims from before');
    const hooks = ['api/billing/revenuecat-webhook.js', 'api/webhooks/paypal/[workspaceId].js', 'api/webhooks/paypal/index.js', 'api/webhooks/billing.js',
      'api/webhooks/stripe-platform.js', 'api/webhooks/twilio/sms.js', 'api/webhooks/stripe/[workspaceId].js', 'api/webhooks/square/[workspaceId].js'];
    const unwrapped = hooks.filter((f) => { const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'); return !/^export default withEventClaims\(handler\);$/m.test(src) || !/markProcessed\(/.test(src); });
    assert(unwrapped.length === 0, `all ${hooks.length} webhooks that claim events are wrapped${unwrapped.length ? ` (missing: ${unwrapped.join(', ')})` : ''}`);
    const schema = readFileSync(new URL('../api/_lib/schema.js', import.meta.url), 'utf8');
    assert(/ALTER TABLE webhook_event_dedup ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ DEFAULT NOW\(\);/.test(schema), 'claims that existed before this change are stamped complete when the column is added');
    const legacy = `evt_legacy_${S}`;
    await sql`INSERT INTO webhook_event_dedup (provider, event_id) VALUES ('test-provider', ${legacy})`;       // how the old code wrote a claim
    await age('test-provider', legacy, 600);
    r = await deliver(webhook(), legacy);
    assert(r.body.deduped === true && worked === 3, 'a claim written by the old code during the deploy is treated as handled, not redone');
  } finally {
    await sql`DELETE FROM webhook_event_dedup WHERE provider = 'test-provider' AND event_id LIKE ${`%_${S}`}`.catch(() => {});
    for (const id of users) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
