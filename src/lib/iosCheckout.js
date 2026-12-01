// Ivy's own checkout, started from the iPhone app.
//
// On the United States App Store the paywall's main button opens Ivy's web
// checkout in the phone's browser (out of the app, the way other
// subscription apps do it); Apple's in-app purchase stays as the second
// option. The server decides the mode (api/_lib/iosCheckout.js), so it can
// be changed without a new app build.
import { useEffect, useState } from 'react';
import { api } from './api.js';
import { isIos, isNative } from './platform.js';
import { getIapStorefront } from './iap.js';
import { openInSystemBrowser } from './native.js';
import { iosCheckoutChoice } from './iosCheckoutChoice.js';

// { web, apple, ready }: what to offer on this phone right now. Off the
// iPhone app both are false and it is ready at once.
export function useIosCheckout(ctx) {
  const ios = isNative() && isIos();
  const mode = ctx?.iosCheckout?.mode || 'apple';
  const storefronts = ctx?.iosCheckout?.storefronts || 'us';
  const needsStorefront = ios && mode !== 'apple' && storefronts !== 'any';
  const [storefront, setStorefront] = useState(null);
  const [ready, setReady] = useState(!needsStorefront);
  useEffect(() => {
    if (!needsStorefront) { setReady(true); return undefined; }
    let live = true;
    setReady(false);
    // Never hold the paywall up on this: after a moment, carry on as "unknown".
    const giveUp = setTimeout(() => { if (live) setReady(true); }, 2500);
    getIapStorefront()
      .then((code) => { if (live) { setStorefront(code); setReady(true); } })
      .catch(() => { if (live) setReady(true); })
      .finally(() => clearTimeout(giveUp));
    return () => { live = false; clearTimeout(giveUp); };
  }, [needsStorefront]);
  return { ...iosCheckoutChoice({ ios, mode, storefronts, storefront }), ready };
}

// Ask the server for a checkout that comes back to the app, and open it in
// the phone's own browser. Returns the server's answer (it may say a trial
// was started without a checkout; the caller handles that).
export async function openWebCheckout({ plan }) {
  const r = await api.post('/billing/checkout', { plan, shown: 'ios-paywall', returnTo: 'app' });
  if (r?.url) openInSystemBrowser(r.url);
  return r;
}

// Back in the app: has the checkout this business last started gone through?
export async function confirmWebCheckout() {
  return api.post('/billing/sync', { latestCheckout: true }).catch(() => null);
}
