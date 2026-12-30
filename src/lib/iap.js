// In-App Purchase wrapper (iOS), on RevenueCat.
//
// RevenueCat is the SDK *and* the server-side source of truth for iOS
// subscription state: it handles the StoreKit minutiae (receipt
// validation, renewals, refunds, grace periods, family sharing, the App
// Store Server Notifications firehose) and forwards a clean event to
// /api/billing/revenuecat-webhook, which is what actually flips a
// workspace to 'active'.
//
// The native SDK is already linked through the Capacitor plugin
// (@revenuecat/purchases-capacitor → PurchasesHybridCommon → RevenueCat
// via CocoaPods). Do NOT also add the RevenueCat Swift Package: that
// links a second copy of the framework into the same binary.
//
// Conventions that must hold, or purchases go to the wrong place:
//   • The RevenueCat appUserID is the business's secret purchase id,
//     which the server hands to the signed-in owner (identifyIapUser).
//     The webhook reads event.app_user_id and finds the business by it,
//     so if the SDK is still anonymous at purchase time the payment lands
//     on an id we can't match and the customer pays for nothing. Call
//     identifyIapUser() as soon as the workspace is known, and
//     logOutIap() on sign-out so the next person on this device does
//     not inherit the previous customer. (Builds up to 1.0.7 used the
//     workspace id itself; the server still accepts their renewals.)
//   • Entitlement: PRO_ENTITLEMENT below must match the entitlement
//     identifier configured in the RevenueCat dashboard.
//   • Products are matched by RevenueCat *package type* (ANNUAL vs the
//     recurring one), not by product id, so renaming products in App
//     Store Connect can't break the paywall.
import { isIos } from './platform.js';
import { api } from './api.js';

const PUBLIC_KEY = import.meta.env.VITE_REVENUECAT_PUBLIC_KEY_IOS || '';

// The entitlement that unlocks the paid product. Overridable so a
// dashboard rename doesn't need a code change.
export const PRO_ENTITLEMENT =
  import.meta.env.VITE_REVENUECAT_ENTITLEMENT_ID || 'ivy_for_solo_businesses_pro';

// PURCHASES_ERROR_CODE values (strings) from the SDK's enum. We branch on
// the code, never on the message text - messages are localized and change.
const CODE = {
  CANCELLED: '1',
  STORE_PROBLEM: '2',
  NOT_ALLOWED: '3',
  PRODUCT_UNAVAILABLE: '5',
  ALREADY_PURCHASED: '6',
  RECEIPT_IN_USE: '13',
  NETWORK: '10',
  PAYMENT_PENDING: '20',
  CONFIGURATION: '23',
  OFFLINE: '35',
};

// Plain-language messages. No numeric codes in anything a user reads.
function messageFor(err) {
  switch (String(err?.code)) {
    case CODE.STORE_PROBLEM:      return 'The App Store had a problem. Please try again in a moment.';
    case CODE.NOT_ALLOWED:        return 'This device is not allowed to make purchases. Check Screen Time restrictions.';
    case CODE.PRODUCT_UNAVAILABLE:return "This plan isn't available on the App Store yet. Please try again later.";
    case CODE.ALREADY_PURCHASED:  return 'You already have this subscription. Tap Restore purchases to bring it over.';
    case CODE.RECEIPT_IN_USE:     return 'This subscription is already attached to a different Ivy account.';
    case CODE.NETWORK:
    case CODE.OFFLINE:            return 'Could not reach the App Store. Check your connection and try again.';
    case CODE.PAYMENT_PENDING:    return 'Your payment is pending approval. Access unlocks once it clears.';
    case CODE.CONFIGURATION:      return 'In-app purchases are not set up yet. Please contact support.';
    default:                      return err?.message || 'Purchase failed. Please try again.';
  }
}

let configured = false;
let configuring = null;
let currentAppUserId = null;
let purchasesPromise = null;
// Why the last configure() attempt failed, so the UI can say the real
// reason instead of the store library's generic "must be configured".
let lastConfigureError = null;
// The server's own reason for refusing the last identify (for example the
// owner already pays for Ivy on the web, so the app must not sell them an
// Apple subscription as well). Shown instead of a generic error.
let lastIdentifyRefusal = null;
export function iapIdentifyRefusal() {
  return lastIdentifyRefusal;
}

// A human-readable reason in-app purchasing cannot run right now, or null
// when it is ready. Used by every purchase entry point and the Account page.
export function iapUnavailableReason() {
  if (!isIos()) return 'In-app purchases only work in the iPhone app.';
  if (!PUBLIC_KEY) return 'This build was made without the App Store purchase key, so subscriptions and promo codes cannot run. Rebuild the app with the key set.';
  if (!configured) {
    return `The App Store purchase service could not start${lastConfigureError ? ` (${lastConfigureError})` : ''}. Sign out and back in, then try again. If it keeps happening, contact support.`;
  }
  return null;
}
export function iapStatus() {
  return { available: iapAvailable(), configured, error: lastConfigureError, reason: iapUnavailableReason() };
}

// Resolves to the MODULE, never the Purchases proxy: resolving a promise
// with a Capacitor plugin proxy makes the engine look up `.then` on it,
// which becomes a native call that does not exist and never settles.
async function purchases() {
  if (!isIos()) throw new Error('IAP is iOS-only');
  if (!purchasesPromise) purchasesPromise = import('@revenuecat/purchases-capacitor');
  return purchasesPromise;
}

// Is in-app purchasing usable at all on this build/device?
export function iapAvailable() {
  return isIos() && !!PUBLIC_KEY;
}

export async function initIAP() {
  if (!iapAvailable()) return false;
  if (configured) return true;
  if (configuring) return configuring;
  configuring = (async () => {
    try {
      const { Purchases: P } = await purchases();
      await P.configure({ apiKey: PUBLIC_KEY });
      configured = true;
      lastConfigureError = null;
      return true;
    } catch (err) {
      lastConfigureError = String(err?.message || err?.code || err || 'unknown error').slice(0, 200);
      console.error('[iap] configure failed:', lastConfigureError);
      return false;
    } finally {
      configuring = null;
    }
  })();
  return configuring;
}

// Tie the RevenueCat customer to OUR workspace. Safe to call repeatedly;
// both calls are skipped when this business is already current.
//
// Two halves, and a purchase needs both before it starts:
//   1. POST /api/billing/iap-identify so the SERVER, which knows who is
//      signed in, hands over the business's secret purchase id.
//   2. SDK logIn with that id, so the webhook event carries it as
//      app_user_id. Only this owner's signed-in app ever has the id, which
//      is what lets the server trust the purchase.
export async function identifyIapUser(workspaceId) {
  const id = workspaceId ? String(workspaceId) : '';
  lastIdentifyRefusal = null;
  if (!iapAvailable() || !id) return false;
  if (!(await initIAP())) return false;
  if (currentAppUserId === id) return true;
  // The server first. Signed in as the owner, the app is given the
  // business's secret purchase id, which is what the purchase is filed
  // under (never the business's own id, which is not a secret: a purchase
  // filed under that proves nothing about who bought). A refusal leaves
  // the SDK with no identity to buy under.
  let appUserId = '';
  try {
    const out = await api.post('/billing/iap-identify', { v: 2 });
    appUserId = out?.appUserId ? String(out.appUserId) : '';
  } catch (err) {
    // 409 = the server refuses on purpose (already billed on the web). Keep
    // its message so the purchase screens can say why nothing was sold.
    if (err?.status === 409 && err?.message) lastIdentifyRefusal = err.message;
    console.error('[iap] server identify failed:', err?.message || err);
    return false;
  }
  if (!appUserId) return false;
  try {
    const { Purchases: P } = await purchases();
    await P.logIn({ appUserID: appUserId });
  } catch (err) {
    console.error('[iap] logIn failed:', err?.message || err);
    return false;
  }
  // Cached by business, and only once both halves have succeeded, so a
  // failed attempt is retried on the next one.
  currentAppUserId = id;
  return true;
}

// Sign-out: drop the RevenueCat identity so the next account on this
// device starts as a fresh anonymous customer instead of inheriting the
// previous owner's subscription.
export async function logOutIap() {
  if (!iapAvailable() || !configured || !currentAppUserId) return;
  try {
    const { Purchases: P } = await purchases();
    await P.logOut();
  } catch (err) {
    // LOG_OUT_ANONYMOUS_USER_ERROR just means there was nothing to drop.
    if (String(err?.code) !== '22') console.error('[iap] logOut failed:', err?.message || err);
  } finally {
    currentAppUserId = null;
  }
}

// True when the customer holds the paid entitlement.
//
// Deliberately forgiving: if the named entitlement is missing but some
// other entitlement is active, treat the customer as paid and warn. A
// dashboard rename should never lock out somebody who is paying.
export function hasProEntitlement(customerInfo) {
  const active = customerInfo?.entitlements?.active || {};
  if (active[PRO_ENTITLEMENT]) return true;
  const other = Object.keys(active);
  if (other.length) {
    console.warn(`[iap] active entitlement(s) ${other.join(', ')} but not "${PRO_ENTITLEMENT}" - check the RevenueCat dashboard.`);
    return true;
  }
  return false;
}

// Current entitlement state, straight from the SDK's cache.
// { active, productId, willRenew, expiresAt, periodType } - all null when unavailable.
export async function checkIapEntitlement({ fresh = false } = {}) {
  const empty = { active: false, productId: null, willRenew: false, expiresAt: null, periodType: null };
  if (!iapAvailable()) return empty;
  if (!(await initIAP())) return empty;
  try {
    const { Purchases: P } = await purchases();
    if (fresh) await P.invalidateCustomerInfoCache().catch(() => {});
    const { customerInfo } = await P.getCustomerInfo();
    const ent = customerInfo?.entitlements?.active?.[PRO_ENTITLEMENT]
      || Object.values(customerInfo?.entitlements?.active || {})[0]
      || null;
    return {
      active: hasProEntitlement(customerInfo),
      productId: ent?.productIdentifier || null,
      willRenew: !!ent?.willRenew,
      expiresAt: ent?.expirationDate || null,
      periodType: ent?.periodType || null,
    };
  } catch (err) {
    console.error('[iap] getCustomerInfo failed:', err?.message || err);
    return empty;
  }
}

// Subscribe to entitlement changes (renewals, cancellations, purchases
// made on another device). Returns an unsubscribe function.
export async function onIapCustomerInfoChange(cb) {
  if (!iapAvailable() || typeof cb !== 'function') return () => {};
  if (!(await initIAP())) return () => {};
  try {
    const { Purchases: P } = await purchases();
    const id = await P.addCustomerInfoUpdateListener((customerInfo) => {
      try { cb({ active: hasProEntitlement(customerInfo), customerInfo }); } catch { /* listener must never throw */ }
    });
    return async () => {
      try {
        const { Purchases: P2 } = await purchases();
        await P2.removeCustomerInfoUpdateListener({ listenerToRemove: id });
      } catch { /* the page is going away anyway */ }
    };
  } catch (err) {
    console.error('[iap] listener failed:', err?.message || err);
    return () => {};
  }
}

// Which country's App Store this phone uses, as StoreKit reports it
// ('USA'), or null when it cannot be read (an older SDK, the simulator, no
// App Store account). The paywall treats null as "not the United States".
export async function getIapStorefront() {
  if (!iapAvailable()) return null;
  if (!(await initIAP())) return null;
  try {
    const { Purchases: P } = await purchases();
    const s = await P.getStorefront();
    const code = s?.countryCode || s?.storefront?.countryCode || null;
    return code ? String(code).toUpperCase() : null;
  } catch {
    return null;
  }
}

// The current offering's packages, normalized for the paywall.
// Empty array on any failure - the paywall falls back to its plain state.
export async function getIapOfferings() {
  if (!iapAvailable()) return [];
  if (!(await initIAP())) return [];
  try {
    const { Purchases: P } = await purchases();
    const result = await P.getOfferings();
    const cur = result?.current;
    if (!cur?.availablePackages?.length) return [];
    return cur.availablePackages.map((pkg) => ({
      identifier: pkg.identifier,
      // RevenueCat gives a localized, currency-correct price string.
      priceString: pkg.product?.priceString || '',
      title: pkg.product?.title || '',
      productId: pkg.product?.identifier || '',
      // 'WEEKLY' | 'MONTHLY' | 'ANNUAL' | 'CUSTOM' …
      period: pkg.packageType || '',
      raw: pkg,
    }));
  } catch (err) {
    console.error('[iap] getOfferings failed:', err?.message || err);
    return [];
  }
}

// StoreKit purchase sheet for one package. Resolves to:
//   { ok: true, hasPro, productId, transactionId }
//   { ok: false, userCancelled: true }
//   { ok: false, error: 'plain language' }
//
// On success RevenueCat fires INITIAL_PURCHASE to our webhook, which is
// what flips subscription_status. `hasPro` lets the UI unlock optimistically
// while that round trip lands.
export async function purchaseIapPackage(pkg) {
  if (!iapAvailable()) return { ok: false, error: iapUnavailableReason() };
  if (!(await initIAP())) return { ok: false, error: iapUnavailableReason() };
  if (!pkg?.raw) return { ok: false, error: 'That plan is unavailable. Please try again.' };
  try {
    const { Purchases: P } = await purchases();
    const r = await P.purchasePackage({ aPackage: pkg.raw });
    return {
      ok: true,
      hasPro: hasProEntitlement(r?.customerInfo),
      productId: r?.productIdentifier || null,
      transactionId: r?.transaction?.transactionIdentifier || null,
    };
  } catch (err) {
    if (String(err?.code) === CODE.CANCELLED || err?.userCancelled) return { ok: false, userCancelled: true };
    return { ok: false, error: messageFor(err) };
  }
}

// Apple requires every app selling subscriptions to offer this, so a
// customer who reinstalls or switches device can recover access.
export async function restoreIapPurchases() {
  if (!iapAvailable()) return { ok: false, error: iapUnavailableReason() };
  if (!(await initIAP())) return { ok: false, error: iapUnavailableReason() };
  try {
    const { Purchases: P } = await purchases();
    // The SDK returns { customerInfo } - reading entitlements off the top
    // level silently reports "nothing to restore" for everyone.
    const { customerInfo } = await P.restorePurchases();
    return { ok: true, hasPro: hasProEntitlement(customerInfo) };
  } catch (err) {
    return { ok: false, error: messageFor(err) };
  }
}

// Apple offer codes (App Store Connect → subscription → Offer Codes).
// Opens Apple's own redemption sheet; the redeemed offer lands on the
// customer's Apple subscription and RevenueCat picks it up from Apple's
// server notifications. Resolves once the sheet is dismissed; `hasPro`
// reflects the entitlement a couple of seconds later, so callers should
// also refresh the workspace from the server.
export async function redeemIapOfferCode() {
  if (!iapAvailable()) return { ok: false, error: iapUnavailableReason() };
  if (!(await initIAP())) return { ok: false, error: iapUnavailableReason() };
  try {
    const { Purchases: P } = await purchases();
    await P.presentCodeRedemptionSheet();
    await new Promise((r) => setTimeout(r, 2500));
    try { await P.syncPurchases(); } catch { /* best effort */ }
    const { customerInfo } = await P.getCustomerInfo();
    return { ok: true, hasPro: hasProEntitlement(customerInfo) };
  } catch (err) {
    return { ok: false, error: messageFor(err) };
  }
}

// Push any local StoreKit transactions up to RevenueCat. Useful when a
// purchase completed but our webhook never saw it.
export async function syncIapPurchases() {
  if (!iapAvailable() || !configured) return false;
  try {
    const { Purchases: P } = await purchases();
    await P.syncPurchases();
    return true;
  } catch (err) {
    console.error('[iap] syncPurchases failed:', err?.message || err);
    return false;
  }
}
