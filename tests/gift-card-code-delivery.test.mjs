// A paid gift card's code always reaches a person.
//
// The code is stored only as a fingerprint, so the email that carries it
// is the one time it exists in readable form. Sending that email was
// "best effort": if it failed (a mistyped address, the mail service
// refusing it) the card was still issued, the buyer still got a receipt
// saying it was on its way, and nobody on earth had the code.
//
//   [1] normal case: the recipient gets the code, the buyer gets a receipt
//       without it
//   [2] the recipient's email cannot be sent: the buyer gets the code, with
//       a note to pass it on, and no second "it's on its way" receipt
//   [3] neither email can be sent: no card is left behind, the payment
//       event is answered as failed so it is retried, and the retry issues
//       the card once the mail service is back
//   [4] the wording a person reads
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/gift-card-code-delivery.test.mjs
import crypto from 'node:crypto';
process.env.STRIPE_SECRET_KEY = 'sk_test_gift_delivery';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_gift_delivery';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { normalizeCode, hashCode } from '../api/_lib/giftCards.js';
import { issueGiftCardFromSession } from '../api/_lib/checkoutFulfillment.js';
import platformWebhook from '../api/webhooks/stripe-platform.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const CODE = /\b[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}\b/;

// The mail service, mocked. `refuse(address)` decides which sends fail.
const emails = [];
let refuse = () => false;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/api\.resend\.com/.test(u)) {
    let body = {}; try { body = JSON.parse(String(init.body)); } catch { /* keep {} */ }
    const to = (body.to || [])[0] || '';
    if (refuse(to)) return json({ message: 'Invalid `to` field.' }, 422);
    emails.push(body);
    return json({ id: `em_${emails.length}` });
  }
  return json({});
};
const mailTo = (addr) => emails.filter((e) => (e.to || []).includes(addr));
const visible = (s) => String(s || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<style[\s\S]*?<\/style>/g, '');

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
async function fire(object, acct, eventId) {
  const payload = JSON.stringify({ id: eventId, type: 'checkout.session.completed', account: acct, data: { object } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET).update(`${ts}.${payload}`).digest('hex');
  const res = mkRes();
  await platformWebhook({ method: 'POST', url: '/api/webhooks/stripe-platform', body: payload,
    headers: { 'stripe-signature': `t=${ts},v1=${sig}`, 'content-type': 'application/json' } }, res);
  return res;
}

async function run() {
  await ensureSchemaApplied();
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`gcd-owner-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${uid}, 'Glow Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, 'Glow Studio', ${`gcd-${S}`})
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = 'Glow Studio'`;
  const acct = `acct_gcd_${S}`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status) VALUES (${wid}, ${acct}, 'complete')`;

  const buyer = `gcd-buyer-${S}@example.com`;
  const session = (n, recipient, { sender = buyer } = {}) => ({
    id: `cs_gcd_${n}_${S}`, mode: 'payment', payment_status: 'paid', status: 'complete', payment_intent: `pi_gcd_${n}_${S}`, amount_total: 7500,
    metadata: { purpose: 'gift_card', workspace_id: wid, amount_cents: '7500', sender_name: 'Pat Sender', ...(sender ? { sender_email: sender } : {}),
      recipient_name: 'Sam Recipient', recipient_email: recipient },
  });
  const cardFor = (n) => sql`SELECT * FROM gift_cards WHERE workspace_id = ${wid} AND stripe_payment_intent = ${`pi_gcd_${n}_${S}`}`.then((r) => r.rows);
  const codeIn = (mail) => (visible(mail?.html).match(CODE) || [])[0] || null;
  const codeMatches = (code, row) => !!code && hashCode(normalizeCode(code)) === row.code_hash;

  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the normal case');
    const r1 = `gcd-r1-${S}@example.com`;
    let out = await issueGiftCardFromSession({ workspaceId: wid, session: session(1, r1) });
    let rows = await cardFor(1);
    assert(out?.marked === 'gift-card-issued' && rows.length === 1 && rows[0].status === 'active' && rows[0].balance_cents === 7500, 'the card is issued for what was paid');
    assert(mailTo(r1).length === 1 && codeMatches(codeIn(mailTo(r1)[0]), rows[0]), 'the recipient is emailed the working code');
    assert(mailTo(buyer).length === 1 && !codeIn(mailTo(buyer)[0]) && /Receipt/.test(mailTo(buyer)[0].subject), 'the buyer gets a receipt, without the code');

    // ════════════════════════════════════════════════════════════════
    console.log("\n[2] the recipient's email cannot be sent");
    emails.length = 0;
    const r2 = `gcd-r2-typo-${S}@example.com`;
    refuse = (to) => to === r2;
    out = await issueGiftCardFromSession({ workspaceId: wid, session: session(2, r2) });
    rows = await cardFor(2);
    assert(out?.marked === 'gift-card-issued' && rows.length === 1 && rows[0].status === 'active', 'the card is still issued');
    assert(mailTo(r2).length === 0, 'nothing reached the recipient (the send was refused)');
    const toBuyer = mailTo(buyer);
    assert(toBuyer.length === 1, `the buyer gets exactly one email (${toBuyer.length})`);
    assert(codeMatches(codeIn(toBuyer[0]), rows[0]), 'and it carries the working code');
    const body2 = visible(toBuyer[0]?.html);
    assert(/could not deliver/i.test(body2) && body2.includes(r2) && /pass on/i.test(body2), 'it says the recipient could not be reached, at which address, and asks the buyer to pass the code on');
    assert(!/on its way|has been emailed the code/i.test(body2), 'it does not claim the recipient was emailed');
    // Buying for yourself with a bad address: there is nobody else to send to.
    emails.length = 0;
    const self = `gcd-self-${S}@example.com`;
    refuse = (to) => to === self;
    let threw = null;
    try { await issueGiftCardFromSession({ workspaceId: wid, session: session(22, self, { sender: self }) }); } catch (e) { threw = e; }
    assert(!!threw && (await cardFor(22)).length === 0, 'buyer and recipient are the same unreachable address: no card is left behind');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] neither email can be sent');
    emails.length = 0;
    const r3 = `gcd-r3-${S}@example.com`;
    refuse = () => true;
    threw = null;
    try { await issueGiftCardFromSession({ workspaceId: wid, session: session(3, r3) }); } catch (e) { threw = e; }
    assert(!!threw && /could not be emailed/i.test(threw.message), 'issuing fails out loud');
    assert((await cardFor(3)).length === 0, 'no card is left behind with a code nobody holds');
    assert(emails.length === 0, 'and no "your gift card is on its way" receipt went out');
    // No buyer address at all and the recipient unreachable: same.
    threw = null;
    try { await issueGiftCardFromSession({ workspaceId: wid, session: session(33, r3, { sender: null }) }); } catch (e) { threw = e; }
    assert(!!threw && (await cardFor(33)).length === 0, 'no buyer address and an unreachable recipient: no card either');

    // Through the real payment event: failed, then retried once mail is back.
    const evt = `evt_gcd_${S}`;
    let res = await fire(session(4, r3), acct, evt);
    assert(res.statusCode >= 500 && (await cardFor(4)).length === 0, `the payment event is answered as failed, so it is sent again (${res.statusCode})`);
    refuse = () => false;
    res = await fire(session(4, r3), acct, evt);
    rows = await cardFor(4);
    assert(res.statusCode === 200 && rows.length === 1, `the retry of the same event issues the card (${res.statusCode})`);
    assert(mailTo(r3).length === 1 && codeMatches(codeIn(mailTo(r3)[0]), rows[0]), 'and the recipient gets the code that works');
    res = await fire(session(4, r3), acct, `${evt}_again`);
    assert((await cardFor(4)).length === 1 && mailTo(r3).length === 1, 'a further delivery of the same payment does not issue or email a second card');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] the wording');
    emails.length = 0;
    refuse = (to) => to !== buyer;
    await issueGiftCardFromSession({ workspaceId: wid, session: session(5, `gcd-r5-${S}@example.com`) });
    const m = mailTo(buyer)[0];
    const text = `${m?.subject} ${visible(m?.html)}`;
    assert(!/[—–]/.test(text), 'no em or en dashes');
    assert(!/stripe|resend|square|paypal/i.test(visible(m?.html).replace(/https?:\/\/\S+/g, '')), 'no vendor names');
    assert(/Glow Studio/.test(text) && /\$75\.00/.test(text), 'it names the business and the amount');
  } finally {
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
