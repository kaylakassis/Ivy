// POST /api/memberships/checkout   body: { membershipId, slug, name, email }
//
// Public, no-auth. Mints a Stripe Checkout subscription session for
// a membership tier on a given workspace's public booking page.
// Workspace is resolved by `slug` (NOT trusted from the membership
// row - same defense-in-depth pattern as /api/calendar/public/contact).
//
// On checkout success, the workspace's webhook (subscription mode)
// creates the client_memberships row + links to a Stripe customer.
import { sql } from '../_lib/db.js';
import { checkoutClient, tooManyCheckouts } from '../_lib/checkoutClients.js';
import { readBody } from '../_lib/body.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { validEmail } from '../_lib/auth.js';
import { loadStripeCreds } from '../_lib/stripeCreds.js';
import { findOrCreateCustomer, createMembershipCheckoutSession } from '../_lib/stripe.js';
import { buyerIsSignedInAs } from '../_lib/checkoutIdentity.js';
import { appUrl } from '../_lib/tokens.js';
import { badRequest, methodNotAllowed, notFound, ok, serverError } from '../_lib/json.js';
import { refusedOnThisHost } from '../_lib/customDomains.js';
import { loadWorkspaceAccess, archivedForbidden } from '../_lib/businessAccess.js';
import { answeredLimitRefusal } from '../_lib/newBusinessLimits.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const ip = getClientIp(req);
    const blocked = await enforce(req, res, [
      { key: `mship:ip:${ip}`, max: 10, windowSeconds: 60 * 60 },
    ]);
    if (blocked) return;

    const body = await readBody(req);
    const slug = (body.slug || '').toString().toLowerCase().trim();
    const membershipId = body.membershipId ? String(body.membershipId) : null;
    const buyerName = (body.name || '').toString().trim().slice(0, 200);
    const buyerEmail = (body.email || '').toString().trim().toLowerCase().slice(0, 200);
    if (!slug) return badRequest(res, 'slug is required');
    if (!membershipId) return badRequest(res, 'membershipId is required');
    if (!buyerName) return badRequest(res, 'Please share your name.');
    if (!validEmail(buyerEmail)) return badRequest(res, 'A valid email is required.');

    // Resolve workspace by slug.
    const cs = await sql`SELECT workspace_id FROM calendar_settings WHERE slug = ${slug}`;
    if (cs.rows.length === 0) return notFound(res, 'No business with that handle');
    const workspaceId = cs.rows[0].workspace_id;
    // On a connected domain, only its own business (api/_lib/customDomains.js).
    if (await refusedOnThisHost(req, res, workspaceId)) return;
    if (!(await loadWorkspaceAccess(workspaceId)).active) return archivedForbidden(res);

    // Fetch + verify the membership belongs to this workspace AND
    // has a Stripe price provisioned. The public flow can't fall
    // back to "create a price now" - that would let a hostile caller
    // mint Stripe products on someone else's account.
    // price_cents is what the new-business payment limit is checked against
    // (amountCents below). It was missing from this list, so the limit saw
    // no amount and an unverified business could sell a membership at any
    // price.
    const m = await sql`
      SELECT id, name, stripe_price_id, active, price_cents
        FROM memberships
       WHERE id = ${membershipId} AND workspace_id = ${workspaceId}
    `;
    const tier = m.rows[0];
    if (!tier) return notFound(res, 'Membership not found');
    if (!tier.active) return badRequest(res, 'This membership is no longer accepting new members.');
    if (!tier.stripe_price_id) return badRequest(res, "This business hasn't finished connecting payments yet.");

    // Memberships are recurring subscriptions - Stripe-only by design
    // (Square/PayPal hosted checkout here is one-time). Say so plainly.
    let creds;
    try { creds = await loadStripeCreds(workspaceId); }
    catch (e) {
      return badRequest(res, e.code === 'no_stripe_connection'
        ? 'Memberships require Stripe. Connect Stripe in Money to offer recurring plans.'
        : e.message);
    }

    // Find-or-create a clients-row + Stripe customer for the buyer
    // BEFORE we mint Checkout, so the webhook can stitch the
    // resulting subscription back to a known client_id.
    // Capitals do not matter: a client the owner typed in as
    // Jane@Example.com must not become a second client row (and a second
    // Stripe customer) here. Every checkout picks the same record when a
    // business has more than one for an address. A record made here is
    // marked unpaid and bounded (api/_lib/checkoutClients.js).
    const cc = await checkoutClient({ req, workspaceId, name: buyerName, email: buyerEmail, source: 'membership' });
    if (cc.limited) return tooManyCheckouts(res, cc.retryAfterSeconds);
    const clientId = cc.clientId;
    let stripeCustomerId = cc.existing?.stripe_customer_id || null;
    // The client's Stripe customer rides along only when the request
    // proves it comes from that person's own signed-in account
    // (api/_lib/checkoutIdentity.js). A typed email proves nothing, and a
    // checkout opened for an existing customer shows their saved card,
    // name and address. Everyone else starts clean with the email filled
    // in; the purchase is tied to the client by the client id in the
    // checkout's metadata.
    const trusted = await buyerIsSignedInAs(req, buyerEmail);
    if (!trusted) stripeCustomerId = null;
    if (trusted && !stripeCustomerId) {
      const cust = await findOrCreateCustomer({
        secretKey: creds.secretKey,

        stripeAccount: creds.stripeAccount,
        email: buyerEmail, name: buyerName,
        workspaceId, clientId,
      });
      stripeCustomerId = cust.id;
      // Defense-in-depth: scope the UPDATE to workspace_id so the
      // public membership-checkout flow can never link a Stripe
      // customer to a clients row outside its own workspace.
      await sql`
        UPDATE clients SET stripe_customer_id = ${stripeCustomerId}
         WHERE id = ${clientId} AND workspace_id = ${workspaceId}
      `;
    }

    const base = appUrl();
    const session = await createMembershipCheckoutSession({
      secretKey: creds.secretKey,

      stripeAccount: creds.stripeAccount,
      priceId: tier.stripe_price_id,
      amountCents: Number(tier.price_cents) || null,
      customerId: stripeCustomerId,
      customerEmail: buyerEmail,
      workspaceId,
      membershipId: tier.id,
      clientId,
      successUrl: `${base}/book/${encodeURIComponent(slug)}?membership=joined`,
      cancelUrl:  `${base}/book/${encodeURIComponent(slug)}?membership=cancel`,
    });
    return ok(res, { url: session.url });
  } catch (err) {
    if (answeredLimitRefusal(res, err)) return undefined;
    return serverError(res, err);
  }
}
