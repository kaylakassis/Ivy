// What the iPhone paywall may offer, as a plain decision with no imports
// (tested in tests/ios-web-checkout.test.mjs).
//
//   mode         from the server (api/_lib/iosCheckout.js):
//                'web-first' | 'web-only' | 'apple'
//   storefronts  'us' (the web button needs the United States App Store)
//                or 'any'
//   storefront   the App Store country the phone reports ('USA'), or null
//                when it cannot be read
//
// Anything unknown or unreadable ends in Apple's in-app purchase only,
// which is always allowed.
export function iosCheckoutChoice({ ios, mode, storefronts, storefront }) {
  if (!ios) return { web: false, apple: false };
  const m = mode === 'web-first' || mode === 'web-only' ? mode : 'apple';
  const code = String(storefront || '').toUpperCase();
  const unitedStates = storefronts === 'any' || code === 'USA' || code === 'US';
  const web = m !== 'apple' && unitedStates;
  return { web, apple: !web || m === 'web-first' };
}
