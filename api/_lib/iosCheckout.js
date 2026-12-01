// How the iPhone app sells Ivy's own subscription.
//
// On the United States App Store an app may send people to a checkout on
// the web. Ivy leads with its own (Stripe) checkout in the browser and
// keeps Apple's in-app purchase as the second option, the way other
// subscription apps do. Apple's rules do not clearly allow an ordinary app
// to drop in-app purchase altogether, and outside the United States the
// link is not allowed at all, so:
//
//   IOS_CHECKOUT_MODE
//     web-first  (default)  web checkout is the main button; "Or subscribe
//                           with Apple" stays underneath
//     web-only              web checkout only (Apple's button hidden). Use
//                           only if Apple has accepted that.
//     apple                 Apple's in-app purchase only, as before
//
//   IOS_CHECKOUT_STOREFRONTS
//     us   (default)  the web button shows only when the phone reports the
//                     United States App Store; if that cannot be read, it
//                     is treated as not the United States
//     any             show it everywhere. Only for an app that is on sale
//                     in the United States App Store alone.
//
// These are read on every request, so a change in Vercel takes effect in
// the installed app with no new build. The mode is always "apple" while
// Ivy's own Stripe checkout is not set up, so the app can never offer a
// checkout that does not exist.
import { platformStripeSecret } from './stripe.js';

const MODES = new Set(['web-first', 'web-only', 'apple']);

export function webCheckoutReady() {
  return !!platformStripeSecret() && !!process.env.IVY_STRIPE_PRICE_ID;
}

export function iosCheckout() {
  const wanted = String(process.env.IOS_CHECKOUT_MODE || '').trim().toLowerCase();
  const mode = !webCheckoutReady() ? 'apple' : (MODES.has(wanted) ? wanted : 'web-first');
  const storefronts = String(process.env.IOS_CHECKOUT_STOREFRONTS || '').trim().toLowerCase() === 'any' ? 'any' : 'us';
  return { mode, storefronts };
}
