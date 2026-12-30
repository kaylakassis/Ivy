// POST /api/programs/checkout
//   body: { programId, name, email, couponCode?, cohortId?, addOn? }
//
// Public. Mints a Stripe Checkout session on the coach's connected account:
// mode 'payment' for one-time programs, 'subscription' (inline recurring
// price) for monthly / yearly ones. Access is granted by the platform
// webhook (metadata.purpose='program'), never by the redirect.
//
// Extras, all decided HERE (never trusted from the page):
//   couponCode  re-checked (findValidCoupon) and passed as discounts[0][coupon]
//   trial       subscription_data[trial_period_days] when the program has
//               trial days and this email has never had a trial (or been a
//               member) of it; otherwise full price and trialUsed: true
//   cohortId    cohort programs: the picked cohort if still open, else the next
//   limits      a cohort with a seat limit, or a code with a use limit: one
//               place is HELD for this buyer while the checkout is open, and
//               the checkout closes after 31 minutes (api/_lib/programHolds.js)
//   addOn       one-time programs with an optional add-on package: a second
//               line item; an "included" package rides in metadata only
import { sql } from '../_lib/db.js';
import { checkoutClient, tooManyCheckouts } from '../_lib/checkoutClients.js';
import { readBody } from '../_lib/body.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { validEmail } from '../_lib/auth.js';
import { loadStripeCreds } from '../_lib/stripeCreds.js';
import { stripeFetch, findOrCreateCustomer } from '../_lib/stripe.js';
import { buyerIsSignedInAs } from '../_lib/checkoutIdentity.js';
import { appUrl } from '../_lib/tokens.js';
import { fetchFinanceSettings } from '../_lib/finance.js';
import { isUuid } from '../_lib/programs.js';
import { findValidCoupon, ensureStripeCoupon, couponDiscountCents, couponLabel, trialEligible, pickCohort, bundleFor, INVALID_CODE } from '../_lib/programCommerce.js';
import { badRequest, methodNotAllowed, notFound, ok, serverError } from '../_lib/json.js';
import { refusedOnThisHost } from '../_lib/customDomains.js';
import { loadWorkspaceAccess, archivedForbidden } from '../_lib/businessAccess.js';
import { answeredLimitRefusal } from '../_lib/newBusinessLimits.js';
import { openCohorts, redemptionCount } from '../_lib/programCommerce.js';
import { holdPlace, dropHolds, cohortMembers, CHECKOUT_MINUTES, holderKeyFor, TOO_MANY_HOLDS } from '../_lib/programHolds.js';

const SPOTS_HELD = 'The last spots are being held for people who are checking out right now. Please try again in a few minutes.';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  // Places held for this checkout; given back if it does not open.
  const held = [];
  try {
    const ip = getClientIp(req);
    if (await enforce(req, res, [{ key: `program:co:${ip}`, max: 10, windowSeconds: 60 * 60 }])) return;
    const body = await readBody(req);
    const programId = String(body.programId || '');
    const buyerName = String(body.name || '').trim().slice(0, 200);
    const buyerEmail = String(body.email || '').trim().toLowerCase().slice(0, 200);
    if (!programId) return badRequest(res, 'programId is required');
    if (!isUuid(programId)) return notFound(res, 'This program is not available.');
    if (!buyerName) return badRequest(res, 'Please share your name.');
    if (!validEmail(buyerEmail)) return badRequest(res, 'A valid email is required.');

    const p = (await sql`SELECT * FROM programs WHERE id = ${programId} AND status = 'published'`).rows[0];
    if (!p) return notFound(res, 'This program is not available.');
    if (Number(p.price_cents) <= 0) return badRequest(res, 'This program is free - ask the coach to add you.');
    const workspaceId = p.workspace_id;
    // On a connected domain, only its own business (api/_lib/customDomains.js).
    if (await refusedOnThisHost(req, res, workspaceId)) return;
    if (!(await loadWorkspaceAccess(workspaceId)).active) return archivedForbidden(res);

    let creds;
    try { creds = await loadStripeCreds(workspaceId); }
    catch (e) { return badRequest(res, e.code === 'no_stripe_connection' ? 'This coach has not connected payments yet.' : e.message); }

    const fin = await fetchFinanceSettings(workspaceId).catch(() => null);
    const currency = (fin?.currency || 'USD').toLowerCase();

    // Checked before anything is created on the payment account.
    let cohort = null;
    if (p.delivery === 'cohort') {
      const picked = await pickCohort(p, body.cohortId && isUuid(String(body.cohortId)) ? String(body.cohortId) : null);
      if (picked.error) return badRequest(res, picked.error);
      cohort = picked.cohort;
    }
    let coupon = null;
    if (body.couponCode) {
      coupon = await findValidCoupon({ program: p, code: body.couponCode, currency });
      if (!coupon) return badRequest(res, INVALID_CODE);
    }
    const bundle = await bundleFor(p);
    const addOn = bundle?.mode === 'addon' && body.addOn === true ? bundle : null;

    // The same record the membership and package checkouts would pick. A
    // record made here is marked unpaid and bounded (api/_lib/checkoutClients.js).
    const cc = await checkoutClient({ req, workspaceId, name: buyerName, email: buyerEmail, source: 'program' });
    if (cc.limited) return tooManyCheckouts(res, cc.retryAfterSeconds);
    const clientId = cc.clientId; const existing = cc.existing;
    let stripeCustomerId = existing?.stripe_customer_id || null;

    // A limit is only real if it still holds when the money arrives. The
    // checks above looked at who has PAID; everyone else with this
    // checkout open right now would get through them too. So take one
    // place for this buyer here, before anything is created on the
    // payment account: a held place counts as taken for the next person.
    // One address holds places for a couple of buyers at most (programHolds.js).
    const place = { workspaceId, programId: p.id, clientId, holderKey: holderKeyFor(ip) };
    if (cohort && cohort.capacity != null) {
      const pickedOne = !!(body.cohortId && isUuid(String(body.cohortId)));
      let h = await holdPlace({ ...place, kind: 'cohort', limitId: cohort.id, limit: cohort.capacity, taken: () => cohortMembers(cohort.id) });
      if (!h.ok && !h.tooMany && !pickedOne) {
        // No start date was picked: the next one that has room.
        for (const next of (await openCohorts(p)).filter((c) => c.id !== cohort.id)) {
          h = next.capacity == null ? { ok: true, id: null }
            : await holdPlace({ ...place, kind: 'cohort', limitId: next.id, limit: next.capacity, taken: () => cohortMembers(next.id) });
          if (h.ok) { cohort = next; break; }
        }
      }
      if (h.tooMany) return badRequest(res, TOO_MANY_HOLDS);
      if (!h.ok) return badRequest(res, h.full && pickedOne ? 'That start date is no longer open. Please pick another.' : SPOTS_HELD);
      if (h.id) held.push(h.id);
    }
    if (coupon && coupon.max_redemptions != null) {
      const h = await holdPlace({ ...place, kind: 'coupon', limitId: coupon.id, limit: coupon.max_redemptions, taken: () => redemptionCount(coupon.id) });
      if (h.tooMany) { await dropHolds(held); return badRequest(res, TOO_MANY_HOLDS); }
      // The same answer as every other code that cannot be used.
      if (!h.ok) { await dropHolds(held); return badRequest(res, INVALID_CODE); }
      held.push(h.id);
    }
    // Existing Stripe customer only for the client's own signed-in account;
    // a typed email gets a clean checkout (api/_lib/checkoutIdentity.js).
    const trusted = await buyerIsSignedInAs(req, buyerEmail);
    if (!trusted) stripeCustomerId = null;
    if (trusted && !stripeCustomerId) {
      const cust = await findOrCreateCustomer({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, email: buyerEmail, name: buyerName, workspaceId, clientId });
      stripeCustomerId = cust.id;
      await sql`UPDATE clients SET stripe_customer_id = ${stripeCustomerId} WHERE id = ${clientId} AND workspace_id = ${workspaceId}`;
    }

    const base = appUrl();
    const recurring = p.billing !== 'one_time';
    const wantsTrial = recurring && !!p.trial_days;
    const trial = wantsTrial && await trialEligible({ program: p, email: buyerEmail, clientId: existing?.id || null });
    const bodyParams = {
      mode: recurring ? 'subscription' : 'payment',
      success_url: `${base}/p/${p.id}?purchased=1`,
      cancel_url: `${base}/p/${p.id}?cancelled=1`,
      ...(stripeCustomerId ? { customer: stripeCustomerId } : { customer_email: buyerEmail }),
      'line_items[0][price_data][currency]': currency,
      'line_items[0][price_data][unit_amount]': Number(p.price_cents),
      'line_items[0][price_data][product_data][name]': p.title,
      'line_items[0][quantity]': 1,
      'metadata[workspace_id]': workspaceId,
      'metadata[program_id]': p.id,
      'metadata[client_id]': clientId,
      'metadata[purpose]': 'program',
    };
    if (cohort) bodyParams['metadata[cohort_id]'] = cohort.id;
    // A code is for the PROGRAM. The payment provider can only apply a
    // coupon to a whole checkout, so with an add-on package in the same
    // checkout it also discounted the package: a 100% code on a $49
    // program made a $600 package free. When the add-on is in the cart the
    // code is therefore taken off the program's own line here and no
    // coupon is sent; the amount goes along in metadata so the sale still
    // records the code and what it took off. (Add-ons are one-time
    // purchases only, so a subscription always uses the provider's coupon.)
    const codeOnProgramLineOnly = !!coupon && !!addOn && !recurring;
    if (coupon && codeOnProgramLineOnly) {
      const off = couponDiscountCents(coupon, p.price_cents);
      bodyParams['line_items[0][price_data][unit_amount]'] = Number(p.price_cents) - off;
      bodyParams['line_items[0][price_data][product_data][description]'] = `${couponLabel(coupon)} with code ${coupon.code}`;
      bodyParams['metadata[coupon_id]'] = coupon.id;
      bodyParams['metadata[coupon_discount_cents]'] = off;
    } else if (coupon) {
      bodyParams['discounts[0][coupon]'] = await ensureStripeCoupon({ coupon, creds });
      bodyParams['metadata[coupon_id]'] = coupon.id;
    }
    if (recurring) {
      bodyParams['line_items[0][price_data][recurring][interval]'] = p.billing;
      bodyParams['subscription_data[metadata][workspace_id]'] = workspaceId;
      bodyParams['subscription_data[metadata][program_id]'] = p.id;
      bodyParams['subscription_data[metadata][client_id]'] = clientId;
      bodyParams['subscription_data[metadata][purpose]'] = 'program';
      if (cohort) bodyParams['subscription_data[metadata][cohort_id]'] = cohort.id;
      if (coupon) bodyParams['subscription_data[metadata][coupon_id]'] = coupon.id;
      if (trial) {
        bodyParams['subscription_data[trial_period_days]'] = Number(p.trial_days);
        // No card on file when the trial ends: the subscription is
        // cancelled, which closes access through the subscription webhook.
        bodyParams['subscription_data[trial_settings][end_behavior][missing_payment_method]'] = 'cancel';
        bodyParams['subscription_data[metadata][trial]'] = '1';
      }
    } else {
      if (bundle) {
        bodyParams['metadata[bundle_package_id]'] = bundle.pkg.id;
        bodyParams['metadata[bundle_mode]'] = bundle.mode;
      }
      if (addOn) {
        bodyParams['line_items[1][price_data][currency]'] = currency;
        bodyParams['line_items[1][price_data][unit_amount]'] = Math.round(Number(addOn.pkg.price || 0) * 100);
        bodyParams['line_items[1][price_data][product_data][name]'] = `${addOn.pkg.name} (add-on)`;
        bodyParams['line_items[1][quantity]'] = 1;
        bodyParams['metadata[addon]'] = '1';
      }
      bodyParams['payment_intent_data[metadata][workspace_id]'] = workspaceId;
      bodyParams['payment_intent_data[metadata][program_id]'] = p.id;
      bodyParams['payment_intent_data[metadata][client_id]'] = clientId;
      bodyParams['payment_intent_data[metadata][purpose]'] = 'program';
    }
    // A held place is held for as long as this checkout can be paid, so
    // the checkout must not stay open for the usual day.
    if (held.length) bodyParams.expires_at = Math.floor(Date.now() / 1000) + CHECKOUT_MINUTES * 60;
    const session = await stripeFetch('/checkout/sessions', { method: 'POST', secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, body: bodyParams });
    return ok(res, {
      url: session.url,
      trialApplied: !!trial, trialUsed: wantsTrial && !trial, trialDays: trial ? Number(p.trial_days) : null,
      couponApplied: !!coupon, addOn: !!addOn, cohortId: cohort?.id || null,
    });
  } catch (err) {
    // No checkout was opened: nobody is paying for these places.
    await dropHolds(held).catch(() => {});
    // The payment account says the code has no uses left (it keeps its own
    // count): the same answer as when ours says so.
    if (err?.stripeCode === 'coupon_expired') return badRequest(res, INVALID_CODE);
    if (answeredLimitRefusal(res, err)) return undefined;
    return serverError(res, err);
  }
}
