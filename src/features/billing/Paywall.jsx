// Paywall modal - UNSKIPPABLE hard wall when the workspace's subscription
// isn't active. Replaces the previous soft wall that let owners route to
// /me and keep working in the free client portal.
//
// Affordances (always rendered, in this order):
//   • Subscribe        - POSTs /api/billing/checkout, redirects to Stripe.
//   • Start free trial - only shown for owners who haven't trialed yet.
//   • Manage billing   - POSTs /api/billing/portal, opens Stripe Customer
//                        Portal so a card update or reactivation doesn't
//                        require a second support touch.
//   • Export my data   - anchor GET /api/account/export. The portability
//                        promise: owners can always retrieve their data,
//                        even when locked out of the app.
//   • Log out          - escape that doesn't compromise the wall.
//
// isClient carve-out: an owner who's ALSO a client of another Ivy
// business gets one labeled link "Go to {business} as a client" → /me.
// Solo owners (isClient === false) get no /me link at all.
//
// Post-checkout: Stripe redirects to /?subscribed=1&session_id=cs_...
// We POST /api/billing/sync to fetch the subscription state directly (so
// the wall drops even before the webhook has landed) and fall back to
// polling /api/me if that misses.
import ExitInterviewSheet from '../../components/ExitInterviewSheet.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { api, apiUrl } from '../../lib/api.js';
import { isIos, isNative } from '../../lib/platform.js';
import { useAuth } from '../../lib/auth.jsx';
import { getIapOfferings, purchaseIapPackage, restoreIapPurchases, identifyIapUser, redeemIapOfferCode, iapUnavailableReason, iapIdentifyRefusal } from '../../lib/iap.js';
import { IVY_PRICE, STACK_TOTAL, IVY_PRICE_ANNUAL, ANNUAL_CYCLE_EQUIV, ANNUAL_SAVINGS_PCT, TRIAL_DAYS, MONTHLY_STACK_SAVINGS } from '../../lib/pricing.js';

import NotABusiness from '../../components/NotABusiness.jsx';
import { useIosCheckout, openWebCheckout, confirmWebCheckout } from '../../lib/iosCheckout.js';
// Real, truthful conversion proof - mirrors the marketing pricing page.
// We deliberately do NOT fabricate star ratings or user counts (Ivy
// has no review corpus to quote); the stack-replacement savings is a
// concrete claim we can stand behind.
const MONTHLY_SAVINGS = MONTHLY_STACK_SAVINGS;

// The benefit list - each row is a real capability gated behind the wall.
const PERKS = [
  'Unlimited clients, bookings & invoices',
  'Ivy AI assistant: 600 messages a month',
  'Cards, Apple Pay, Cash App Pay, ACH and more through your own Stripe',
  'Documents + legally-binding e-signatures',
  'Client messaging, all in one inbox',
  'Your own website and booking page at joinivy.ai/yourbusiness',
];
// The phone card shows these three lines so the whole offer, the price and
// the button fit on one screen. Every item is in the full list above, which
// is one tap away ("See everything included").
const PERKS_SHORT = [
  'Unlimited clients, bookings and invoices',
  'Ivy AI assistant, website and booking page',
  'Documents, e-signatures and client messaging',
];

function useCompact() {
  const q = () => (typeof window !== 'undefined') && (window.innerWidth <= 480 || window.innerHeight <= 760);
  const [c, setC] = useState(q);
  useEffect(() => {
    const on = () => setC(q());
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return c;
}

function fmtLongDate(d) {
  try { return new Date(d).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }); } catch { return String(d); }
}

export default function Paywall({ ctx, onRefresh }) {
  const { signOut } = useAuth();
  const [whyOpen, setWhyOpen] = useState(false);
  // Phone card: the full feature list, opened from "See everything included".
  const [allPerks, setAllPerks] = useState(false);
  const [whyDone, setWhyDone] = useState(false);
  const sub = ctx?.subscription || null;
  // Phones (and short windows): tighter spacing, no hero icon, and the
  // buy button pinned below the scroll so the card never fills the screen.
  const compact = useCompact();
  // iPhone app: Ivy's web checkout (in the phone's browser) first, Apple's
  // in-app purchase second, as the server allows (src/lib/iosCheckout.js).
  const iosPay = useIosCheckout(ctx);
  // True once a web checkout has been opened from the app: when the person
  // comes back, the app checks whether it went through.
  const [awaitingWeb, setAwaitingWeb] = useState(false);
  const checkingWeb = useRef(false);
  const [busy, setBusy]   = useState(null); // 'trial' | 'subscribe' | 'portal' | 'logout' | 'syncing' | null
  const [err, setErr]     = useState(null);
  // Set when checkout was refused because a plan already exists: the error
  // box then offers Manage billing. (Apple plans are managed on the
  // iPhone; the server's message says where.)
  const [manageHint, setManageHint] = useState(null);
  // The error box sits in the scrolling middle of the wall, below the plan
  // card, so on a short screen it can be out of sight. Bring it into view.
  const errRef = useRef(null);
  useEffect(() => {
    if (err) errRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [err, manageHint]);
  // Neutral status (not an error), e.g. after Apple's code sheet closes.
  const [note, setNote]   = useState(null);
  const [winback, setWinback] = useState(null); // {percentOff, durationMonths, promoCode, expiresAt}
  // Billing period. Weekly is the honest default; annual is the highlighted
  // LTV option (saves ~20%). Flows into the checkout call. (The internal key
  // stays 'monthly' — it just selects the non-annual Stripe price — but the
  // plan bills weekly.)
  const [plan, setPlan]   = useState('monthly'); // 'monthly' = the weekly plan | 'annual'
  // Multi-step trust-building "priming" flow shown only for trial-eligible
  // users (and never during a win-back, where we want one strong claim
  // screen). Step 1: "$0 today". Step 2: "we'll remind you before it ends".
  // Step 3: the existing plan card + commit CTA. Non-trial paths (winback,
  // reactivation, expired) skip the priming entirely.
  const [primingStep, setPrimingStep] = useState(1);
  const [params, setParams] = useSearchParams();
  const synced = useRef(false);
  const winbackTried = useRef(false);

  // Owners who are ALSO clients of another business get one labeled link
  // out - the wall stays unskippable from THEIR perspective (they can't
  // dodge it for their own workspace), but their access to other
  // businesses' client portals isn't collateral damage.
  const clientOnlyBusiness = ctx?.isClient && ctx?.memberships?.length
    ? ctx.memberships[0]
    : null;

  // After Stripe Checkout success, hit /sync to flip the row before the
  // webhook arrives. Only runs once per mount even if the modal re-renders.
  useEffect(() => {
    const subscribed = params.get('subscribed');
    const sessionId  = params.get('session_id');
    if (subscribed !== '1' || !sessionId || synced.current) return;
    synced.current = true;
    setBusy('syncing'); setErr(null); setNote(null);
    (async () => {
      try {
        await api.post('/billing/sync', { sessionId });
        await onRefresh();
      } catch (e) {
        // Webhook will eventually catch up - start a short poll loop.
        await pollForActive(onRefresh, 6, 1500);
      }
      // Clean the success/cancel params so a refresh doesn't re-run sync.
      const next = new URLSearchParams(params);
      next.delete('subscribed');
      next.delete('session_id');
      setParams(next, { replace: true });
      setBusy(null);
    })();
  }, [params, onRefresh, setParams]);

  const cancelled = params.get('subscribed') === 'cancelled';

  // Beacon: tell the server we SAW the wall, so the win-back cron has a
  // first-seen timestamp to count from even for owners who bounce without
  // tripping any gated endpoint. Idempotent server-side. Fire-and-forget.
  const seenBeacon = useRef(false);
  useEffect(() => {
    if (seenBeacon.current) return;
    seenBeacon.current = true;
    api.post('/billing/seen-paywall', {}).catch(() => {});
  }, []);

  // Abandoned-cart win-back: the moment an owner bails out of Stripe
  // checkout and returns to the wall, ask the server for their one-time
  // discount and surface it inline. ensureWinbackOffer is idempotent +
  // one-per-workspace, so cancelling repeatedly can't farm coupons.
  // Runs once per mount.
  useEffect(() => {
    if (!cancelled || winbackTried.current) return;
    winbackTried.current = true;
    api.post('/billing/winback-offer', {})
      .then((r) => {
        // Only render the offer when the numeric terms are actually
        // present - guards against a malformed eligible:true response
        // rendering "NaN% off" / "$NaN/mo".
        if (r?.eligible
            && Number.isFinite(r.percentOff) && r.percentOff > 0
            && Number.isFinite(r.durationMonths) && r.durationMonths > 0) {
          setWinback(r);
        }
      })
      .catch(() => { /* no offer is a fine outcome - fall back to the plain banner */ });
  }, [cancelled]);

  // Back from the browser: ask the server whether the checkout this
  // business last started has gone through, then give the webhook a moment.
  const checkWebCheckout = async () => {
    if (checkingWeb.current) return;
    checkingWeb.current = true;
    setBusy('syncing'); setErr(null); setNote(null);
    try {
      await confirmWebCheckout();
      let active = false;
      for (let i = 0; i < 5 && !active; i++) {
        const me = await api.get('/me').catch(() => null);
        if (me?.subscription?.isActive) active = true;
        else await new Promise((r) => setTimeout(r, 1000));
      }
      await onRefresh?.();
      if (!active) setNote('We have not seen a finished checkout yet. If you completed it in your browser, give it a moment and tap "I finished checkout".');
    } finally {
      setBusy(null);
      checkingWeb.current = false;
    }
  };
  const checkWebRef = useRef(checkWebCheckout);
  checkWebRef.current = checkWebCheckout;
  useEffect(() => {
    if (!awaitingWeb) return undefined;
    let handle = null; let live = true;
    const onVisible = () => { if (document.visibilityState === 'visible') checkWebRef.current(); };
    document.addEventListener('visibilitychange', onVisible);
    import('@capacitor/app')
      .then(({ App }) => App.addListener('appStateChange', (s) => { if (s?.isActive) checkWebRef.current(); }))
      .then((h) => { if (live) handle = h; else h?.remove?.(); })
      .catch(() => {});
    return () => { live = false; document.removeEventListener('visibilitychange', onVisible); handle?.remove?.(); };
  }, [awaitingWeb]);

  // `via` is 'apple' only from the "Or subscribe with Apple" link.
  const subscribe = async (via) => {
    setBusy('subscribe'); setErr(null); setNote(null); setManageHint(null);
    // iOS in-app purchase branch. Apple requires that subscriptions sold
    // INSIDE the app go through StoreKit - we can't redirect to a Stripe
    // checkout URL from within the WebView without violating App Store
    // Review Guideline 3.1.1. So on iOS we run the StoreKit purchase
    // sheet via RevenueCat instead; on success, RC's webhook
    // (/api/billing/revenuecat-webhook) flips subscription_status to
    // 'active', and we poll /api/me to pick up the change - same
    // pattern as Stripe post-checkout.
    //
    // Where the server allows it (the United States App Store), the main
    // button instead opens Ivy's own checkout in the phone's browser, out
    // of the app, and this branch is only reached from "Or subscribe with
    // Apple" or when the web checkout is not offered.
    if (isIos() && !(iosPay.web && via !== 'apple')) {
      try {
        // Tie the RC customer to this workspace BEFORE buying so the
        // resulting webhook carries our workspace id as app_user_id.
        // ctx.owns.id is the workspace - the value the webhook matches on.
        const identified = await identifyIapUser(ctx?.owns?.id);
        if (!identified) {
          setErr(iapIdentifyRefusal() || iapUnavailableReason() || 'We could not start a purchase on this account. Please sign out and back in, then try again.');
          setBusy(null);
          return;
        }
        const offerings = await getIapOfferings();
        // Match by package type so the user's toggle picks the right Apple
        // product: the annual toggle → the ANNUAL package; otherwise the first
        // non-annual package (the recurring plan, currently WEEKLY). Matching
        // "not annual" rather than a hardcoded 'MONTHLY' keeps this correct
        // across billing-period changes (weekly/monthly).
        const pkg = plan === 'annual'
          ? (offerings.find((o) => o.period === 'ANNUAL') || offerings[0])
          : (offerings.find((o) => o.period !== 'ANNUAL') || offerings[0]);
        if (!pkg) {
          setErr('In-app purchase isn\'t available right now. Please try again in a moment.');
          setBusy(null);
          return;
        }
        const result = await purchaseIapPackage(pkg);
        if (result.userCancelled) { setBusy(null); return; }
        if (!result.ok) { setErr(result.error || 'Purchase failed'); setBusy(null); return; }
        // Webhook → DB flip takes a beat. Poll /api/me up to ~6s; same
        // pattern as the Stripe post-checkout sync. onRefresh re-fetches
        // /api/me, which drops the wall once subscription_status is active.
        setBusy('syncing');
        let active = false;
        for (let i = 0; i < 6 && !active; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          const me = await api.get('/me').catch(() => null);
          if (me?.subscription?.isActive) active = true;
        }
        await onRefresh?.();
        setBusy(null);
      } catch (e) {
        setErr(e?.message || 'Could not start purchase');
        setBusy(null);
      }
      return;
    }
    try {
      // winback is a monthly-only offer (checkout.js scopes the coupon to
      // monthly), so the toggle is hidden while it's showing - `plan`
      // stays 'monthly' in that case.
      const fromApp = isIos();
      const r = fromApp ? await openWebCheckout({ plan }) : await api.post('/billing/checkout', { plan, shown: 'paywall' });
      // Fallback path: Stripe isn't configured yet on the server, so
      // checkout.js granted a no-card trial instead of returning a Stripe
      // URL. Refresh the context so the paywall closes and the user lands
      // in the working app.
      if (r.trialStarted) {
        if (onRefresh) await onRefresh();
        else window.location.reload();
        return;
      }
      if (!r.url) throw new Error('No checkout URL returned');
      if (fromApp) {
        // The checkout is now open in the phone's browser. Wait here; the
        // app checks by itself when the person comes back.
        setAwaitingWeb(true);
        setBusy(null);
        setNote('Finish checkout in your browser, then come back to Ivy. It opens up on its own.');
        return;
      }
      window.location.href = r.url;
    } catch (e) {
      setErr(e.message || 'Could not start checkout');
      const refused = e?.status === 409 ? e.details : null;
      setManageHint(refused?.provider === 'stripe' ? 'portal' : null);
      setBusy(null);
    }
  };

  // Apple-required affordance: "Restore purchases" so a user who
  // re-installs Ivy on a new device can recover their entitlements
  // without contacting support. Only shown in the iOS build.
  const restorePurchases = async () => {
    setBusy('restore'); setErr(null); setNote(null);
    try {
      const identified = await identifyIapUser(ctx?.owns?.id);
      if (!identified) { setErr(iapIdentifyRefusal() || iapUnavailableReason() || 'Restore failed'); setBusy(null); return; }
      const r = await restoreIapPurchases();
      if (!r.ok) { setErr(r.error || 'Restore failed'); setBusy(null); return; }
      // Give RC's webhook a moment to land, then refresh.
      await new Promise((res) => setTimeout(res, 1500));
      await onRefresh?.();
      setBusy(null);
      if (!r.hasPro) setErr('No active subscription found on this Apple ID.');
    } catch (e) {
      setErr(e?.message || 'Restore failed');
      setBusy(null);
    }
  };

  // Apple offer code (a free month, a discount) handed out by Ivy. Apple's
  // own sheet does the redeeming; we just refresh afterwards.
  const redeemCode = async () => {
    setBusy('redeem'); setErr(null); setNote(null);
    try {
      const identified = await identifyIapUser(ctx?.owns?.id);
      if (!identified) { setErr(iapIdentifyRefusal() || iapUnavailableReason() || 'Could not open the redemption screen.'); setBusy(null); return; }
      const r = await redeemIapOfferCode();
      if (!r.ok) { setErr(r.error || 'Could not open the redemption screen.'); setBusy(null); return; }
      // Apple's sheet returns as soon as it opens, before the person has
      // typed a code, so "no subscription yet" here is normal, not an
      // error. A successful redemption unlocks Ivy on its own (the
      // purchase listener in AppShell refreshes the account).
      await new Promise((res) => setTimeout(res, 1500));
      await onRefresh?.();
      setBusy(null);
      if (!r.hasPro) setNote('Once Apple confirms your code, Ivy unlocks on its own. If it has not after a minute, tap Restore purchases.');
    } catch (e) {
      setErr(e?.message || 'Could not redeem the code');
      setBusy(null);
    }
  };

  const openBillingPortal = async () => {
    setBusy('portal'); setErr(null); setNote(null);
    try {
      const r = await api.post('/billing/portal', {});
      if (!r.url) throw new Error('No portal URL returned');
      window.location.href = r.url;
    } catch (e) {
      // Common case: no stripe_customer_id yet (owner never reached
      // checkout). Surface the helpful message rather than the raw error.
      setErr(e.message || 'Could not open billing portal');
      setBusy(null);
    }
  };

  const logout = async () => {
    setBusy('logout'); setErr(null); setNote(null);
    // Go through the auth provider's signOut, never a bare /auth/logout:
    // it is what clears the native session token from the Keychain, the
    // on-device cache of /me and /dashboard, the remembered landing and
    // the RevenueCat identity. Posting to the endpoint directly logs the
    // browser out but leaves all of that behind for the next person who
    // signs in on this device.
    try { await signOut(); } catch { /* clearing locally is what matters */ }
    window.location.href = isNative() ? '/welcome' : '/signin';
  };

  // "Email me a copy": POST /api/account/export mails the full JSON export.
  // Works on the iPhone app too, where a file download does not.
  const [exportNote, setExportNote] = useState(null);
  const emailExport = async () => {
    setBusy('export'); setExportNote(null);
    try {
      const j = (await api.post('/account/export')) || {};
      setExportNote(j.attached ? 'Sent. Check your inbox for a .json file with everything in it.' : 'Your export is large, so we emailed you a download link instead.');
    } catch (e) {
      setExportNote(e.message || 'Could not send the export. Please try again.');
    } finally {
      setBusy(null);
    }
  };

  // Distinguish trial-expired from never-trialed so the copy matches.
  // A 'trialing' status that isn't active means the trial window has
  // lapsed. (daysRemaining is null - not 0 - for an expired trial, so
  // the old `=== 0` check never fired and this copy was dead.)
  const trialExpired = sub?.status === 'trialing' && !sub?.isActive;
  // Exit question for a trial that ran out (the server says who: GET /api/me
  // exitInterview.kind === 'trial', and not yet answered).
  const askWhy = trialExpired && ctx?.exitInterview?.kind === 'trial' && !ctx?.exitInterview?.answered && !whyDone;
  const everTrialed  = !!sub?.trialEndsAt;
  const wasPaid      = sub?.status === 'cancelled' || sub?.status === 'past_due';
  // The trial CTA only makes sense for owners who've never trialed; for
  // everyone else the wall leads straight to Subscribe.
  const canTrial = !everTrialed;
  const syncing  = busy === 'syncing';
  // Price string for the subscribe CTAs, reflecting the selected period.
  const priceLabel = plan === 'annual' ? `$${IVY_PRICE_ANNUAL}/yr` : `$${IVY_PRICE}/week`;

  // Show the 2 trust-building "priming" screens only for trial-eligible
  // owners; win-back / reactivation / expired flows jump straight to the
  // plan card (one strong claim, not three).
  const showPriming = canTrial && !winback && !syncing && primingStep < 3;

  const heading = syncing      ? 'Confirming your subscription…'
                : wasPaid       ? 'Pick up where you left off'
                : trialExpired  ? 'Your free trial has ended'
                : canTrial      ? `Start your ${TRIAL_DAYS}-day free trial`
                :                 'Subscribe to keep going';

  // Free access is waiting on this address (a comp invite) but the email
  // is not confirmed yet: no plans, no sell, just the one step that
  // unlocks it. /api/me only sets pendingCompInvite for the signed-in
  // owner's own unconfirmed address.
  if (ctx?.pendingCompInvite && !ctx?.user?.emailVerifiedAt && !syncing) {
    return <ConfirmEmailForFreeAccess email={ctx?.user?.email} onRefresh={onRefresh} onLogout={logout} busy={busy}/>;
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="paywall-title" style={{
      position: 'fixed', inset: 0, zIndex: 200,
      background: 'rgba(10, 12, 8, 0.62)',
      backdropFilter: 'blur(8px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: compact ? 'calc(env(safe-area-inset-top, 0px) + 14px) 16px calc(env(safe-area-inset-bottom, 0px) + 14px)' : 16,
    }}>
      {/* Opened from "Not subscribing? Tell us why" below. */}
      {whyOpen && (
        <ExitInterviewSheet due kind="trial" manual
          onDone={() => setWhyDone(true)} onClose={() => setWhyOpen(false)}/>
      )}
      <div className="card" style={{
        width: '100%', maxWidth: compact ? 400 : 430, maxHeight: compact ? '100%' : '94vh',
        // The whole card scrolls as one when the screen is short. (The body
        // used to scroll in its own small window, so on a laptop the plan
        // card showed as a sliver tucked behind the Subscribe button.)
        display: 'flex', flexDirection: 'column', padding: 0, overflowX: 'hidden', overflowY: 'auto',
        overscrollBehavior: 'contain',
        boxShadow: '0 30px 70px rgba(0,0,0,0.32)',
      }}>
        {/* ─── HERO BAND ─────────────────────────────────────────────
            Mirrors the top-earner format (bold icon + benefit headline
            over a colored band) but uses Ivy's accent tint, so it
            reads on-brand in both Calm + Bold themes. */}
        <div style={{
          padding: compact ? '14px 18px 12px' : '26px 28px 22px',
          background: 'linear-gradient(160deg, var(--accent-soft), var(--accent-tint))',
          borderBottom: '1px solid var(--border)',
          textAlign: 'center',
        }}>
          {!compact && <div style={{
            width: 52, height: 52, borderRadius: 14, margin: '0 auto 14px',
            background: 'var(--accent)', color: 'var(--accent-ink)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: 'var(--shadow)',
          }}><Icons.Trending size={24}/></div>}
          <h2 id="paywall-title" style={{
            margin: 0, fontFamily: 'var(--font-display)', fontWeight: 500,
            fontSize: compact ? 20 : 25, lineHeight: 1.15, letterSpacing: '-0.02em', color: 'var(--fg)',
          }}>{heading}</h2>
          {!syncing && !compact && (
            <p style={{ margin: '8px auto 0', maxWidth: 320, color: 'var(--fg-2)', fontSize: 13.5, lineHeight: 1.5 }}>
              Everything you run your business on - clients, calendar, invoices,
              documents, messaging - in one place.
            </p>
          )}
          {/* Lapsed owners (ended trial, cancelled, suspended): say plainly
              what clients see right now, and that it is a state, not a loss. */}
          {!syncing && !canTrial && !sub?.dataDeletionAt && (
            <p style={{ margin: '10px auto 0', maxWidth: 340, color: 'var(--muted)', fontSize: 12.5, lineHeight: 1.5 }}>
              While your subscription is paused, your booking page, website and client
              portal are archived. Resubscribe and everything is exactly as you left it.
            </p>
          )}
          {/* Paid subscription lapsed: the 7-day retention clock is running.
              Say the date plainly and put the two ways to get the data right here,
              because this screen is all a lapsed owner can reach. */}
          {!syncing && sub?.dataDeletionAt && (
            <div role="alert" style={{
              margin: '12px auto 0', maxWidth: 360, textAlign: 'left',
              padding: '10px 12px', borderRadius: 10,
              background: 'var(--danger-soft, rgba(220,60,60,.10))', border: '1px solid var(--danger, #c0392b)',
              color: 'var(--fg)', fontSize: 12.5, lineHeight: 1.5,
            }}>
              <strong>{trialExpired ? 'Your trial has ended.' : 'Your access has ended.'} Your data is permanently deleted on {fmtLongDate(sub.dataDeletionAt)}.</strong>{' '}
              Download it before then, or {trialExpired ? 'pick a plan' : 'resubscribe'} to keep everything exactly as it is.
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                {!isNative() && (
                  <a href={apiUrl('/account/export')} download className="btn btn-ghost" style={{ padding: '5px 10px', fontSize: 12.5, textDecoration: 'none' }}>
                    Download my data
                  </a>
                )}
                <button type="button" onClick={emailExport} disabled={busy != null} className="btn btn-ghost" style={{ padding: '5px 10px', fontSize: 12.5 }}>
                  {busy === 'export' ? 'Sending…' : 'Email me a copy'}
                </button>
              </div>
              {exportNote && <div style={{ marginTop: 6, color: 'var(--fg-2)' }}>{exportNote}</div>}
            </div>
          )}
        </div>

        {/* ─── BODY (the whole card scrolls if the viewport is short) ── */}
        <div style={{
          padding: compact ? '12px 16px 6px' : '20px 24px 22px',
          display: 'flex', flexDirection: 'column', gap: compact ? 10 : 14,
          flex: '0 0 auto',
        }}>
          {syncing ? (
            <p style={{ margin: '6px 0', color: 'var(--fg-2)', fontSize: 14, lineHeight: 1.55, textAlign: 'center' }}>
              Stripe just confirmed your payment. We're refreshing your
              account - this usually takes a couple of seconds.
            </p>
          ) : showPriming ? (
            <PrimingStep step={primingStep} setStep={setPrimingStep} canTrial={canTrial} offerClient={canTrial && !clientOnlyBusiness}/>
          ) : (
            <>
              {/* Truthful savings proof - the refs' "social proof / save
                  X%" slot, filled with a claim we can stand behind. */}
              {MONTHLY_SAVINGS > 0 && (!compact || allPerks) && (
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '9px 12px', borderRadius: 10,
                  background: 'var(--surface-2)', border: '1px solid var(--border)',
                  fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.4,
                }}>
                  <Icons.Spark size={15} stroke="var(--accent)"/>
                  <span>
                    Replaces <strong style={{ color: 'var(--fg)' }}>${STACK_TOTAL}/mo</strong> of
                    stitched-together tools - <strong style={{ color: 'var(--ok)' }}>save about ${MONTHLY_SAVINGS}/mo</strong>.
                  </span>
                </div>
              )}

              {/* Benefit list */}
              <ul style={{
                margin: 0, padding: 0, listStyle: 'none',
                display: 'flex', flexDirection: 'column', gap: compact ? 6 : 9,
                fontSize: compact ? 13 : 13.5, color: 'var(--fg-2)', lineHeight: 1.35,
              }}>
                {(compact && !allPerks ? PERKS_SHORT : PERKS).map((p) => (
                  <li key={p} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{
                      flex: '0 0 auto', width: 18, height: 18, borderRadius: 99,
                      background: 'var(--accent-soft)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      <Icons.Check size={11} sw={2.6} stroke="var(--accent)"/>
                    </span>
                    {p}
                  </li>
                ))}
              </ul>
              {compact && (
                <button type="button" onClick={() => setAllPerks((v) => !v)} aria-expanded={allPerks} data-paywall-all-perks
                  className="btn btn-ghost" style={{ alignSelf: 'flex-start', padding: '0 0 0 28px', margin: '-6px 0 -4px', fontSize: 12.5, color: 'var(--accent)', minHeight: 32 }}>
                  {allPerks ? 'Show less' : 'See everything included'}
                </button>
              )}

              {/* ─── BILLING PERIOD TOGGLE ───────────────────────────
                  Every week (honest default) vs Annual (highlighted LTV
                  option - saves ~20%). Hidden while a monthly-only
                  win-back offer is showing. */}
              {!winback && (
                <div role="tablist" aria-label="Billing period" style={{
                  display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 2,
                }}>
                  {[
                    { key: 'monthly', label: 'Every week', sub: `$${IVY_PRICE}/week` },
                    { key: 'annual',  label: 'Annual',         sub: `$${IVY_PRICE_ANNUAL}/yr`, tag: `Save ~${ANNUAL_SAVINGS_PCT}%` },
                  ].map((opt) => {
                    const active = plan === opt.key;
                    return (
                      <button key={opt.key} type="button" role="tab" aria-selected={active}
                        onClick={() => setPlan(opt.key)} disabled={busy != null}
                        style={{
                          position: 'relative', textAlign: 'left', cursor: 'pointer',
                          padding: '10px 12px', borderRadius: 12,
                          border: `2px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                          background: active ? 'var(--accent-soft)' : 'var(--surface)',
                        }}>
                        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg)' }}>{opt.label}</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>{opt.sub}</div>
                        {opt.tag && (
                          <span style={{
                            position: 'absolute', top: -9, right: 8,
                            padding: '1px 7px', borderRadius: 99,
                            background: 'var(--ok)', color: '#fff',
                            fontSize: 9.5, fontWeight: 700, letterSpacing: '0.03em', textTransform: 'uppercase',
                          }}>{opt.tag}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* ─── PLAN CARD (highlighted "best offer" style) ──────
                  Reflects the selected billing period. The badge + accent
                  border match the refs' featured-plan treatment. */}
              <div data-plan-terms style={compact ? { marginTop: 0 } : {
                position: 'relative', marginTop: 2,
                padding: '16px 16px 14px', borderRadius: 14,
                border: '2px solid var(--accent)', background: 'var(--surface)',
              }}>
                {/* On a phone the two plan buttons above already carry the
                    name and price, so the box, the badge and the repeated
                    price row are left out and the card fits on one screen.
                    The wording below is the same everywhere. */}
                {!compact && <div style={{
                  position: 'absolute', top: -10, right: 14,
                  padding: '2px 10px', borderRadius: 99,
                  background: 'var(--accent)', color: 'var(--accent-ink)',
                  fontSize: 10.5, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase',
                }}>{canTrial ? `${TRIAL_DAYS} days free` : (plan === 'annual' ? `Save ~${ANNUAL_SAVINGS_PCT}%` : 'Full access')}</div>}

                {!compact && <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--fg)', flex: 1 }}>{plan === 'annual' ? 'Ivy Annual' : 'Ivy Weekly'}</span>
                  <span style={{
                    fontFamily: 'var(--font-num)', fontSize: compact ? 24 : 28, fontWeight: 600,
                    color: 'var(--fg)', letterSpacing: '-0.02em',
                  }}>${plan === 'annual' ? IVY_PRICE_ANNUAL : IVY_PRICE}</span>
                  <span style={{ fontSize: 13, color: 'var(--muted)' }}>{plan === 'annual' ? '/yr' : '/week'}</span>
                </div>}
                <div style={compact ? { fontSize: 13, color: 'var(--fg)', fontWeight: 600, lineHeight: 1.4 } : { marginTop: 4, fontSize: 12.5, color: 'var(--muted)' }}>
                  {plan === 'annual'
                    ? (canTrial
                        ? `Free for ${TRIAL_DAYS} days, then $${IVY_PRICE_ANNUAL}/yr (~$${ANNUAL_CYCLE_EQUIV}/week) - save about ${ANNUAL_SAVINGS_PCT}%. Cancel anytime.`
                        : `$${IVY_PRICE_ANNUAL}/yr (~$${ANNUAL_CYCLE_EQUIV}/week) · save about ${ANNUAL_SAVINGS_PCT}%. Cancel anytime.`)
                    : (canTrial
                        ? `Free for ${TRIAL_DAYS} days, then $${IVY_PRICE} every week. Cancel anytime.`
                        : `$${IVY_PRICE}/week · one plan, no per-seat fees. Cancel anytime.`)}
                </div>
                {/* App Store rule 3.1.2: the subscription screen itself must
                    show the length, price, auto-renewal and links to the
                    Terms of Service and Privacy Policy. */}
                <div style={{ marginTop: compact ? 5 : 8, fontSize: compact ? 11 : 11.5, color: 'var(--muted)', lineHeight: compact ? 1.4 : 1.45 }}>
                  Auto-renews {plan === 'annual' ? 'every year' : 'every week'} until cancelled. Cancel any time in
                  {isNative() && isIos() && !iosPay.web ? ' your Apple ID subscriptions' : ' Account'}. By subscribing you agree to the{' '}
                  <a href="/terms" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>Terms of Service</a> and{' '}
                  <a href="/privacy" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>Privacy Policy</a>.
                  {/* A free trial with a card: say the day the card is charged. */}
                  {canTrial && !winback && (!(isNative() && isIos()) || iosPay.web) && (
                    <span data-first-charge>{' '}Your card is charged on {new Date(Date.now() + TRIAL_DAYS * 864e5).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })} unless you cancel before then.</span>
                  )}
                  {!(isNative() && isIos()) && ' Have a promo code? You can enter it on the checkout page.'}
                  {isNative() && isIos() && iosPay.web && <span data-web-checkout-note>{' '}Checkout opens in your browser, outside the app.</span>}
                </div>
              </div>

              {/* Abandoned-cart win-back: when checkout was cancelled AND
                  the server handed us a one-time discount, the plain
                  "cancelled" note is replaced by the offer. Subscribing
                  from here is auto-discounted server-side (checkout.js
                  reads the stamped coupon) - no code entry needed. */}
              {cancelled && winback && (
                <div style={{
                  padding: '12px 14px', borderRadius: 12,
                  background: 'linear-gradient(160deg, var(--accent-soft), var(--accent-tint))',
                  border: '1px solid var(--accent)',
                }}>
                  <div style={{
                    fontFamily: 'var(--font-display)', fontWeight: 500, fontSize: 16,
                    letterSpacing: '-0.01em', color: 'var(--fg)',
                  }}>
                    Wait - {winback.percentOff}% off your first {winback.durationMonths} months
                  </div>
                  <div style={{ marginTop: 4, fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.45 }}>
                    That's <strong style={{ color: 'var(--fg)' }}>
                      ${(IVY_PRICE * (1 - winback.percentOff / 100)).toFixed(2)}/week
                    </strong> for {winback.durationMonths} months. The discount applies automatically at
                    checkout{winback.promoCode ? <> - or use code <strong>{winback.promoCode}</strong></> : null}.
                    {winback.expiresAt && (
                      <span style={{ color: 'var(--muted)' }}> Expires {new Date(winback.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}.</span>
                    )}
                  </div>
                </div>
              )}

              {cancelled && !winback && (
                <div style={{
                  padding: '8px 12px', borderRadius: 8,
                  background: 'var(--surface-2)', border: '1px solid var(--border)',
                  color: 'var(--fg-2)', fontSize: 12.5,
                }}>Checkout was cancelled - try again whenever you're ready.</div>
              )}

              {err && (
                <div ref={errRef} style={{
                  padding: '8px 12px', borderRadius: 8,
                  background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
                  color: 'var(--danger)', fontSize: 12.5,
                }}>
                  {err}
                  {manageHint === 'portal' && !isIos() && (
                    <div style={{ marginTop: 6 }}>
                      <button type="button" onClick={openBillingPortal} disabled={busy != null}
                        className="btn btn-ghost" style={{ padding: '3px 0', fontSize: 12.5, color: 'var(--accent)' }}>
                        {busy === 'portal' ? 'Opening…' : 'Manage billing'}
                      </button>
                    </div>
                  )}
                </div>
              )}
              {!err && note && (
                <div style={{
                  padding: '8px 12px', borderRadius: 8,
                  background: 'var(--surface-2)', border: '1px solid var(--border)',
                  color: 'var(--fg-2)', fontSize: 12.5,
                }}>{note}</div>
              )}

            </>
          )}
        </div>

        {/* ─── PINNED FOOTER: the buy button, trust line and the escape
            links stay visible below the scrolling body, so on a phone the
            card never hides its own call to action. */}
        {!syncing && !showPriming && (
          <div style={{
            flex: '0 0 auto',
            padding: compact ? '8px 16px 12px' : '0 24px 22px',
            display: 'flex', flexDirection: 'column', gap: compact ? 6 : 14,
          }}>
              {/* ─── PRIMARY CTA ─────────────────────────────────────
                  One dominant button, like every top-earner. For owners
                  who can still trial, the trial is primary (lowest
                  friction) with subscribe as a quiet secondary. */}
              {canTrial && !winback ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {/* Card-backed trial: this starts the free trial AND collects
                      the card (Stripe trial-with-card on web, Apple intro offer
                      on iOS) via the same commit flow as a paid subscribe. */}
                  <button onClick={subscribe} disabled={busy != null || !iosPay.ready}
                    className="btn btn-primary"
                    style={{ justifyContent: 'center', padding: compact ? '12px 16px' : '14px 16px', fontSize: 15 }}>
                    {busy ? 'Starting…' : `Start ${TRIAL_DAYS}-day free trial`}
                    {!busy && <Icons.Arrow size={14} sw={2.2}/>}
                  </button>
                </div>
              ) : (
                <button onClick={subscribe} disabled={busy != null || !iosPay.ready}
                  className="btn btn-primary"
                  style={{ justifyContent: 'center', padding: compact ? '12px 16px' : '14px 16px', fontSize: 15 }}>
                  {busy === 'subscribe' ? 'Redirecting…'
                    : winback ? `Claim ${winback.percentOff}% off - $${(IVY_PRICE * (1 - winback.percentOff / 100)).toFixed(2)}/week`
                    : `Subscribe - ${priceLabel}`}
                  {busy !== 'subscribe' && <Icons.Arrow size={14} sw={2.2}/>}
                </button>
              )}

              {/* iPhone app, web checkout offered: what to do after paying
                  in the browser, and Apple's own purchase as the other way. */}
              {awaitingWeb && (
                <button type="button" onClick={checkWebCheckout} disabled={busy != null} data-web-checkout-check
                  className="btn btn-outline" style={{ justifyContent: 'center', padding: '10px 14px', fontSize: 13.5 }}>
                  I finished checkout
                </button>
              )}
              {isIos() && iosPay.web && iosPay.apple && (
                <button type="button" onClick={() => subscribe('apple')} disabled={busy != null} data-apple-option
                  className="btn btn-ghost" style={{ justifyContent: 'center', padding: '4px 8px', fontSize: 13, color: 'var(--fg-2)', minHeight: 40 }}>
                  Or subscribe with Apple
                </button>
              )}

              {/* Reassurance microcopy - the refs' "No payment now ·
                  Cancel anytime" trust line. "No payment now" only shows
                  when it's literally true (no-card trial). */}
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                gap: 6, fontSize: 11.5, color: 'var(--muted)',
              }}>
                <Icons.Check size={12} sw={2.4} stroke="var(--ok)"/>
                {canTrial ? 'No payment due today · Cancel anytime' : 'Secure checkout · Cancel anytime'}
              </div>

              {/* ─── Secondary affordances - the entire hard-wall escape
                  surface. Manage billing only when a Stripe customer
                  exists; Export hits the ungated data-portability GET;
                  Log out clears the session. */}
              <div style={{
                display: 'flex', flexWrap: 'wrap', justifyContent: 'center',
                gap: compact ? 0 : 4, marginTop: compact ? 0 : 2, paddingTop: compact ? 0 : 12,
                borderTop: compact ? 'none' : '1px solid var(--border)',
                fontSize: compact ? 12 : 12.5,
              }}>
                {ctx?.hasBillingRecord && !isIos() && (
                  <>
                    <button onClick={openBillingPortal} disabled={busy != null}
                      className="btn btn-ghost"
                      style={{ padding: compact ? '2px 6px' : '5px 9px', color: 'var(--muted)', minHeight: compact ? 34 : undefined }}>
                      {busy === 'portal' ? 'Opening…' : 'Manage billing'}
                    </button>
                    <span aria-hidden="true" style={{ color: 'var(--muted-2)', alignSelf: 'center' }}>·</span>
                  </>
                )}
                {/* App Store Review Guideline 3.1.1 requires a visible
                    Restore Purchases affordance on every IAP-using screen.
                    Only rendered in the iOS build. */}
                {isIos() && (
                  <>
                    <button onClick={restorePurchases} disabled={busy != null}
                      className="btn btn-ghost"
                      style={{ padding: compact ? '2px 6px' : '5px 9px', color: 'var(--muted)', minHeight: compact ? 34 : undefined }}>
                      {busy === 'restore' ? 'Restoring…' : 'Restore purchases'}
                    </button>
                    <span aria-hidden="true" style={{ color: 'var(--muted-2)', alignSelf: 'center' }}>·</span>
                    <button onClick={redeemCode} disabled={busy != null}
                      className="btn btn-ghost"
                      style={{ padding: compact ? '2px 6px' : '5px 9px', color: 'var(--muted)', minHeight: compact ? 34 : undefined }}>
                      {busy === 'redeem' ? 'Opening…' : 'Have a promo code?'}
                    </button>
                    <span aria-hidden="true" style={{ color: 'var(--muted-2)', alignSelf: 'center' }}>·</span>
                  </>
                )}
                {/* A trial that ran out: one quiet link to say what stopped
                    them. Never a pop-up here; this screen is for subscribing. */}
                {askWhy && (
                  <>
                    <button type="button" onClick={() => setWhyOpen(true)} disabled={busy != null} data-paywall-why
                      className="btn btn-ghost"
                      style={{ padding: compact ? '2px 6px' : '5px 9px', color: 'var(--muted)', minHeight: compact ? 34 : undefined }}>
                      Not subscribing? Tell us why
                    </button>
                    <span aria-hidden="true" style={{ color: 'var(--muted-2)', alignSelf: 'center' }}>·</span>
                  </>
                )}
                {isNative() ? (
                  // The iPhone app cannot save a downloaded file (and a bare
                  // link points into the app, not at the server): email it.
                  <button type="button" onClick={emailExport} disabled={busy != null}
                    className="btn btn-ghost"
                    style={{ padding: compact ? '2px 6px' : '5px 9px', color: 'var(--muted)', minHeight: compact ? 34 : undefined }}>
                    {busy === 'export' ? 'Sending…' : 'Email my data'}
                  </button>
                ) : (
                  <a href={apiUrl('/account/export')} download
                    className="btn btn-ghost"
                    style={{ padding: compact ? '2px 6px' : '5px 9px', color: 'var(--muted)', textDecoration: 'none', minHeight: compact ? 34 : undefined }}>
                    Export my data
                  </a>
                )}
                <span aria-hidden="true" style={{ color: 'var(--muted-2)', alignSelf: 'center' }}>·</span>
                <button onClick={logout} disabled={busy != null}
                  className="btn btn-ghost"
                  style={{ padding: compact ? '2px 6px' : '5px 9px', color: 'var(--muted)', minHeight: compact ? 34 : undefined }}>
                  {busy === 'logout' ? 'Signing out…' : 'Log out'}
                </button>
              </div>
              {/* The alert above shows this note when it is on screen. */}
              {isNative() && exportNote && !sub?.dataDeletionAt && (
                <div role="status" style={{ fontSize: 12.5, color: 'var(--fg-2)', textAlign: 'center' }}>{exportNote}</div>
              )}

              {/* isClient carve-out: one labeled link to the OTHER
                  business's portal - never a generic /me link. */}
              {clientOnlyBusiness && (
                <a href="/me"
                  className="btn btn-ghost"
                  style={{
                    alignSelf: 'center', fontSize: 12.5, color: 'var(--muted)',
                    textDecoration: 'none',
                  }}>
                  Go to {clientOnlyBusiness.businessName} as a client →
                </a>
              )}

              {/* Someone who created a business account by mistake and is
                  really a client of a business. Only before any plan or
                  trial; the server checks again. */}
              {canTrial && !clientOnlyBusiness && <NotABusiness variant="link"/>}

              {/* Trust line - every top-earner closes with Terms/Privacy.
                  On phones the plan card already links both. */}
              {!compact && <div style={{
                textAlign: 'center', fontSize: 11, color: 'var(--muted-2)', marginTop: 2,
              }}>
                <a href="/terms" style={{ color: 'inherit', textDecoration: 'underline' }}>Terms of Service</a>
                {'  ·  '}
                <a href="/privacy" style={{ color: 'inherit', textDecoration: 'underline' }}>Privacy</a>
              </div>}
          </div>
        )}
      </div>
    </div>
  );
}

// Two trust-building screens shown BEFORE the plan card for trial-eligible
// owners. Pattern from the funnel teardown video / Cali-style paywalls:
// (1) emphasize "$0 today" so the user knows they aren't being charged now;
// (2) tell them we'll remind them before the trial ends, framing the
// payment-method requirement as low-risk; (3) is the existing plan card,
// rendered by the parent when primingStep === 3. Each priming screen is a
// single big card + one "Continue" CTA, so the cognitive load is one
// decision at a time. Skipped entirely for win-back / lapsed users (the
// parent gates with `canTrial && !winback`).
function PrimingStep({ step, setStep, canTrial, offerClient }) {
  if (!canTrial) return null;
  const screens = [
    {
      icon: 'Spark',
      title: `Free for ${TRIAL_DAYS} days. $0 charged today.`,
      body: `Add your card to unlock everything - bookings, invoices, messaging, your website. You won't be billed until the ${TRIAL_DAYS}-day trial ends, so cancel anytime before then and you'll never pay a cent.`,
      cta: 'Continue',
    },
    {
      icon: 'Bell',
      title: "We'll remind you before the trial ends.",
      body: `A couple of days before your trial wraps up, we'll send a heads-up email so you can decide. No surprise charges. Cancel in one tap from your account, anytime.`,
      cta: 'See the plan',
    },
  ];
  const s = screens[Math.max(0, Math.min(step - 1, screens.length - 1))];
  const Icon = Icons[s.icon] || Icons.Check;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18, padding: '8px 0' }}>
      {/* Step pip indicator: two filled dots for the priming screens + one
          outline dot representing the upcoming plan card. */}
      <div style={{ display: 'flex', justifyContent: 'center', gap: 6 }}>
        {[1, 2, 3].map((n) => (
          <span key={n} style={{
            width: 8, height: 8, borderRadius: 99,
            background: n === step ? 'var(--accent)' : 'var(--surface-2)',
            border: '1px solid var(--border)',
          }}/>
        ))}
      </div>
      <div style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        gap: 14, padding: '24px 18px', textAlign: 'center',
        background: 'var(--surface-2)', border: '1px solid var(--border)',
        borderRadius: 14,
      }}>
        <div style={{
          width: 48, height: 48, borderRadius: 99,
          background: 'var(--accent-soft)', color: 'var(--accent)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <Icon size={22} sw={2}/>
        </div>
        <div style={{
          fontFamily: 'var(--font-display)', fontWeight: 500,
          fontSize: 20, lineHeight: 1.2, letterSpacing: '-0.015em',
          color: 'var(--fg)',
        }}>{s.title}</div>
        <p style={{ margin: 0, fontSize: 13.5, color: 'var(--fg-2)', lineHeight: 1.55 }}>{s.body}</p>
      </div>
      <button onClick={() => setStep(step + 1)}
        className="btn btn-primary"
        style={{ justifyContent: 'center', padding: '13px 16px', fontSize: 15 }}>
        {s.cta} <Icons.Arrow size={14} sw={2.2}/>
      </button>
      {step > 1 && (
        <button onClick={() => setStep(step - 1)}
          className="btn btn-ghost"
          style={{ justifyContent: 'center', fontSize: 12.5, color: 'var(--muted)' }}>
          Back
        </button>
      )}
      {/* A client who created a business account by mistake meets this
          card first. The way out is on every step, not only the last. */}
      {offerClient && <NotABusiness variant="link"/>}
    </div>
  );
}

// Gentle wall for an invitee whose email is not confirmed yet. The free
// access is granted the moment they confirm (server side), so the only
// actions are: resend the link, check again, or log out.
export function ConfirmEmailForFreeAccess({ email, onRefresh, onLogout, busy }) {
  const [state, setState] = useState(null); // 'sending' | 'sent' | 'checking' | null
  const [msg, setMsg] = useState(null);
  const resend = async () => {
    setState('sending'); setMsg(null);
    try {
      const r = await api.post('/auth/resend-verification');
      if (r?.alreadyVerified) {
        setState('checking');
        await onRefresh?.();
        setState(null);
        return;
      }
      setState('sent');
      setMsg('Sent. Check your inbox (and your spam folder).');
    } catch (e) {
      setState(null);
      setMsg(e?.message || 'We could not send the email right now. Please try again in a few minutes.');
    }
  };
  const check = async () => {
    setState('checking'); setMsg(null);
    try {
      const r = await onRefresh?.();
      if (r && !r.subscription?.isActive) setMsg("We don't see your confirmation yet. Tap the link in the email, then try again.");
    } catch { /* the wall stays; nothing to report */ }
    setState(null);
  };
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="paywall-confirm-title" style={{
      position: 'fixed', inset: 0, zIndex: 200,
      background: 'rgba(10, 12, 8, 0.62)', backdropFilter: 'blur(8px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
    }}>
      <div className="card" style={{ width: '100%', maxWidth: 420, padding: '28px 26px', textAlign: 'center', boxShadow: '0 30px 70px rgba(0,0,0,0.32)' }}>
        <div style={{
          width: 52, height: 52, borderRadius: 14, margin: '0 auto 14px',
          background: 'var(--accent-soft)', color: 'var(--accent)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}><Icons.Mail size={24}/></div>
        <h2 id="paywall-confirm-title" style={{
          margin: 0, fontFamily: 'var(--font-display)', fontWeight: 500,
          fontSize: 23, lineHeight: 1.2, letterSpacing: '-0.02em', color: 'var(--fg)',
        }}>Confirm your email to unlock your free access</h2>
        <p style={{ margin: '10px auto 0', maxWidth: 340, color: 'var(--fg-2)', fontSize: 14, lineHeight: 1.55 }}>
          We sent a link to <strong>{email}</strong>. Tap it and your free access turns on. No card needed.
        </p>
        {msg && <p role="status" style={{ margin: '12px 0 0', fontSize: 13, color: 'var(--muted)' }}>{msg}</p>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 20 }}>
          <button onClick={resend} disabled={!!state || !!busy} className="btn btn-primary"
            style={{ justifyContent: 'center', padding: '12px 16px', fontSize: 15 }}>
            {state === 'sending' ? 'Sending…' : 'Resend the email'}
          </button>
          <button onClick={check} disabled={!!state || !!busy} className="btn btn-outline"
            style={{ justifyContent: 'center' }}>
            {state === 'checking' ? 'Checking…' : "I've confirmed it"}
          </button>
          <button onClick={onLogout} disabled={!!busy} className="btn btn-ghost"
            style={{ justifyContent: 'center', fontSize: 12.5, color: 'var(--muted)' }}>
            Log out
          </button>
        </div>
      </div>
    </div>
  );
}

// Refresh + recheck up to `attempts` times. Resolves once isActive becomes
// true or attempts run out - caller decides what to do with the timeout.
async function pollForActive(refresh, attempts, intervalMs) {
  for (let i = 0; i < attempts; i++) {
    const r = await refresh();
    if (r?.subscription?.isActive) return true;
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  return false;
}
