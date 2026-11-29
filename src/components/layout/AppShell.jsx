// AppShell - viewport-aware layout.
//   Desktop (≥ 1024px): full sidebar (248px) + topbar + main
//   Tablet  (721-1024): icon-only sidebar (64px) + topbar + main
//   Mobile  (≤ 720px):  hamburger button + slide-in drawer + bottom nav + main
//
// Wraps everything in UserContextProvider so the floating ViewToggle and
// the Paywall (which gates the business app when the workspace's
// subscription isn't active) can read /api/me from a single round-trip.
import React, { useEffect, useRef, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { ErrorBoundary } from '../../lib/monitoring.js';
import { tryStaleChunkRecovery } from '../../lib/staleChunk.js';
import Sidebar from './Sidebar.jsx';
import Topbar from './Topbar.jsx';
import VerifyEmailBanner from '../VerifyEmailBanner.jsx';
import MobileBottomNav from './MobileBottomNav.jsx';
import MobileDrawer from './MobileDrawer.jsx';
import Paywall from '../../features/billing/Paywall.jsx';
import AccountOnHold from '../../features/billing/AccountOnHold.jsx';
import SubscriptionBanner from '../../features/billing/SubscriptionBanner.jsx';
import Walkthrough from '../../features/onboarding/Walkthrough.jsx';
import RequiredAnswersSheet from '../../features/onboarding/RequiredAnswersSheet.jsx';
import ImpersonationBanner from '../ImpersonationBanner.jsx';
import CommandPalette from '../CommandPalette.jsx';
import TermsAcceptModal from '../TermsAcceptModal.jsx';
import PrivacyUpdateNotice from '../PrivacyUpdateNotice.jsx';
import IvyDock from '../../features/ivy/IvyDock.jsx';
import { IvyProvider } from '../../features/ivy/state.jsx';
import TutorialOverlay from '../TutorialOverlay.jsx';
import { TutorialProvider } from '../../lib/tutorialState.jsx';
import { NAV, TITLES } from '../../lib/nav.js';
import { consumePartnerRef } from '../../lib/partnerRef.js';
import { useTweaks } from '../../lib/tweaks.js';
import { useViewport } from '../../lib/viewport.js';
import { syncPushOnLaunch } from '../../lib/push.js';
import NativePushPrompt from '../NativePushPrompt.jsx';
import ReviewPrompt from '../ReviewPrompt.jsx';
import { identifyIapUser, onIapCustomerInfoChange } from '../../lib/iap.js';
import { UserContextProvider, useUserContext } from '../../lib/userContext.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { isNative } from '../../lib/platform.js';
import PageTransition from '../motion/PageTransition.jsx';
import { useExitAnimation } from '../motion/useExitAnimation.js';
import { initNative } from '../../lib/native.js';
import PullToRefresh from '../PullToRefresh.jsx';
import OfflineBanner from '../OfflineBanner.jsx';
import { trackScreen } from '../../lib/screenTrack.js';
import ExitInterviewSheet from '../ExitInterviewSheet.jsx';
import OfflineSync from '../offline/OfflineSync.jsx';

export default function AppShell() {
  return (
    <UserContextProvider>
      <IvyProvider>
        <TutorialProvider>
          <AppShellInner/>
        </TutorialProvider>
      </IvyProvider>
    </UserContextProvider>
  );
}

// How long after finishing set-up a new owner is still offered the welcome
// tour automatically (once). Older accounts open it from the (i) instead.
export const TOUR_AUTO_DAYS = 14;
function isRecent(ts, days) {
  if (!ts) return false;
  const t = new Date(ts).getTime();
  return Number.isFinite(t) && Date.now() - t < days * 86400e3 && Date.now() - t > -86400e3;
}

function AppShellInner() {
  const [tweaks] = useTweaks();
  const location = useLocation();
  const navigate = useNavigate();
  const viewport = useViewport();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [walkthroughOverride, setWalkthroughOverride] = useState(null);
  const { ctx, refresh } = useUserContext();
  // /account is reached from the sidebar profile menu and isn't in
  // NAV proper. Resolve it explicitly so the Topbar shows the right
  // title + the right tutorial (rather than falling back to NAV[0]
  // and blasting the Dashboard tutorial on every Account visit).
  const ACCOUNT = { id: 'account', to: '/account' };
  const MORE = { id: 'more', to: '/more' };
  const PROGRESS = { id: 'progress', to: '/progress' };
  const current = location.pathname === '/account' ? ACCOUNT
    : location.pathname === '/more' ? MORE
    : location.pathname === '/progress' ? PROGRESS
    // (A page inside a tool, like /programs/<id>, keeps that tool's title
    // and its (i) tutorial instead of falling back to Home's.)
    : (NAV.find(n => n.to === location.pathname)
      || NAV.find(n => location.pathname.startsWith(`${n.to}/`))
      || NAV[0]);
  const t = TITLES[current.id] || TITLES.dashboard;
  const native = isNative();

  // Native app: pages open with their own big heading ("Clients" + a line
  // of copy) right under a header that already says "Clients". Two titles
  // is what makes a screen read as a web page, so mark the page heading
  // that repeats the header title (and the one-line blurb under it) and
  // let CSS hide them. Pages that lead with something else - the
  // dashboard's "Good morning." - keep their heading. Observed rather
  // than edited per page so every tab behaves the same.
  const pageRef = useRef(null);
  useEffect(() => {
    if (!native) return;
    const root = pageRef.current;
    if (!root) return;
    const norm = (v) => (v || '').trim().replace(/[.:]$/, '').toLowerCase();
    const want = norm(t.title);
    let raf = 0;
    const mark = () => {
      raf = 0;
      root.querySelectorAll('.page-title').forEach((h) => {
        const dup = norm(h.textContent) === want;
        h.toggleAttribute('data-dup-title', dup);
        const sib = h.nextElementSibling;
        if (sib && sib.children.length === 0) sib.toggleAttribute('data-dup-sub', dup);
      });
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(mark); };
    schedule();
    const mo = new MutationObserver(schedule);
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    return () => { mo.disconnect(); cancelAnimationFrame(raf); };
  }, [native, t.title, location.pathname]);

  // Paywall only applies to owners. Client-only users land here briefly
  // when the role router is still resolving - never gate them.
  //
  // Preview hook: a super-admin can force the wall to render via
  // ?previewPaywall=1 to see the live component on any deploy without
  // expiring a real subscription. Gated to isSuperAdmin so it's not a
  // public bypass of anything (the wall blocks, it never grants access),
  // and it only forces the wall ON - it can't turn a real wall off.
  const { user: authUser, impersonating } = useAuth();
  const previewPaywall = !!authUser?.isSuperAdmin
    && new URLSearchParams(location.search).get('previewPaywall') === '1';
  // On a risk hold: the on-hold screen replaces the paywall (subscribing
  // would not unlock it).
  const onHold = !!(ctx?.isOwner && ctx?.subscription?.onHold);
  const needsPaywall = !onHold && ((ctx?.isOwner && !ctx?.subscription?.isActive) || previewPaywall);
  // Either wall is up: the first-run overlays, Ivy and pull to refresh wait.
  const walled = needsPaywall || onHold;
  // Required onboarding answers sheet (RequiredAnswersSheet): after the
  // paywall, never while an admin is viewing as this owner. While it is
  // open the other first-run overlays (tour, tutorial, Ivy bubble, push
  // and review prompts) wait so nothing stacks on top of it.
  const [answersOpen, setAnswersOpen] = useState(false);
  const answersEnabled = !walled && !impersonating;

  // Auto-launch the in-app walkthrough on first render after signup +
  // onboarding complete. AccountPage's "Replay" button writes
  // ?walkthrough=1 into the URL to override the dismissed state without
  // a full DB refetch round-trip.
  const walkthroughRequested = location.search.includes('walkthrough=1');
  // Asking for the tour again after closing it once in the same visit: each
  // new request (the (i) button, Account's replay) clears the "closed" flag.
  useEffect(() => {
    if (walkthroughRequested) setWalkthroughOverride((o) => (o === false ? null : o));
  }, [walkthroughRequested, location.key]);
  // Tight gate: don't auto-launch the walkthrough until we KNOW the
  // workspace is active. Without the explicit isActive check, a brief
  // window while ctx is still loading (or a stale ?walkthrough=1 in the
  // URL on a still-incomplete workspace) renders the walkthrough modal
  // on TOP of the paywall, blocking the user from starting their trial.
  // The walkthrough naturally fires the moment they activate.
  const subActive = ctx?.subscription?.isActive === true;
  // The welcome tour starts by itself ONCE for a new owner, the first time
  // they reach Home after set-up, so nobody is dropped into the app with no
  // direction. "New" means set-up finished in the last TOUR_AUTO_DAYS days
  // and the tour never finished or closed (closing it stamps
  // walkthroughCompletedAt, so it does not come back). Never while an
  // operator is viewing as the owner. It only begins on Home, so a link
  // from an email to an invoice or a booking is not hijacked; once begun it
  // is latched (walkthroughOverride) because the tour itself moves between
  // screens. Anyone can watch it again from the (i) on Home or More, or from
  // Account (?walkthrough=1). The paywall and the required-answers sheet
  // still come first, and the iPhone notifications sheet waits for it.
  const tourDue = !!ctx?.isOwner && !impersonating
    && !ctx?.walkthroughCompletedAt
    && isRecent(ctx?.owns?.onboardedAt, TOUR_AUTO_DAYS)
    && location.pathname === '/dashboard';
  useEffect(() => {
    if (tourDue && walkthroughOverride === null && !walled && !answersOpen && subActive) setWalkthroughOverride(true);
  }, [tourDue, walkthroughOverride, walled, answersOpen, subActive]);
  const showWalkthrough = !walled
    && !answersOpen
    && subActive
    && walkthroughOverride !== false
    && (walkthroughOverride === true || walkthroughRequested);

  // Native app: silently refresh the APNs device token on launch when
  // the user already granted notifications (Apple rotates tokens; the
  // server upserts). No-op on web, never prompts.
  // Bind this device's notifications (iPhone token or browser subscription)
  // to the signed-in owner. Never prompts.
  useEffect(() => { Promise.resolve().then(() => syncPushOnLaunch()).catch(() => {}); }, []);
  useEffect(() => { initNative(); }, []);

  // iOS in-app purchases: bind the RevenueCat customer to this workspace as
  // soon as we know it. The billing webhook matches on app_user_id, so an
  // unidentified purchase would take the money and never unlock anything.
  // Also listen for entitlement changes (renewal, cancellation, a purchase
  // made on another device) and re-read /api/me when one lands.
  const workspaceId = ctx?.owns?.id || null;
  useEffect(() => {
    if (!workspaceId) return undefined;
    let stop = null; let live = true;
    identifyIapUser(workspaceId).catch(() => {});
    onIapCustomerInfoChange(() => { refresh?.(); })
      .then((off) => { if (live) stop = off; else off?.(); })
      .catch(() => {});
    return () => { live = false; stop?.(); };
  }, [workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Mirror the direction class onto <body> so React portals (dropdowns, modals)
  // rendered into document.body inherit the same CSS variables we use everywhere.
  useEffect(() => {
    document.body.classList.remove('dir-calm', 'dir-bold');
    document.body.classList.add(`dir-${tweaks.direction}`);
    return () => document.body.classList.remove(`dir-${tweaks.direction}`);
  }, [tweaks.direction]);

  // Reserve space for the fixed bottom nav on mobile so page content can
  // scroll past it. Toggled via body class so global.css handles the rest.
  useEffect(() => {
    if (viewport.isMobile) document.body.classList.add('has-mobile-nav');
    else document.body.classList.remove('has-mobile-nav');
    return () => document.body.classList.remove('has-mobile-nav');
  }, [viewport.isMobile]);

  // Hard paywall body class: tells global.css to (a) scroll-lock the page
  // behind the wall and (b) hide the floating .view-toggle pill (the
  // previous escape hatch). The Paywall renders the isClient carve-out
  // itself when applicable, so removing the global toggle is safe.
  useEffect(() => {
    if (walled) document.body.classList.add('app-walled');
    else document.body.classList.remove('app-walled');
    return () => document.body.classList.remove('app-walled');
  }, [walled]);

  // Which screen was opened (a name only), for Admin > First week. Owners
  // only, and never while an operator is viewing as this owner.
  useEffect(() => {
    if (ctx?.isOwner && !impersonating && !walled) trackScreen(location.pathname, location.search);
  }, [location.pathname, location.search, ctx?.isOwner, impersonating, walled]);

  // Close the drawer on route change so nav-tap-to-page just works.
  useEffect(() => { setDrawerOpen(false); }, [location.pathname]);

  // Opened from an accountability-partner link (?ptr=...): count it once.
  useEffect(() => { consumePartnerRef(location.search); }, [location.search]);
  // Keep the drawer mounted for its 140ms exit so it slides out instead
  // of vanishing (useExitAnimation flags it with .is-closing meanwhile).
  const drawerExit = useExitAnimation(viewport.isMobile && !native && drawerOpen);

  return (
    <div className={`app-root dir-${tweaks.direction}`}>
      <ImpersonationBanner/>
      {/* .app-frame: min-height 100vh in global.css. Screens that must fit
          the viewport exactly (Ivy) add body.ivy-fill, which turns the
          whole chain into a definite height so the page can flex into it. */}
      <div className="app-frame">
        {viewport.isDesktop && <Sidebar direction={tweaks.direction} variant="full" />}
        {viewport.isTablet  && <Sidebar direction={tweaks.direction} variant="compact" />}

        {/* No min-height here. The wrapper below is already min-height:100vh
            with border-box padding, and align-items:stretch sizes <main> to
            it. Adding 100vh again made the page taller than the screen by
            exactly the tab-bar/pill padding, which is the strip of blank
            page you could scroll into on every short screen. */}
        <main style={{
          flex: 1, minWidth: 0,
          display: 'flex', flexDirection: 'column',
          minHeight: 0,
        }}>
          <SubscriptionBanner />
          <VerifyEmailBanner />
          <Topbar
            title={t.title}
            subtitle={t.subtitle}
            tabId={current.id}
            isMobile={viewport.isMobile}
            isTablet={viewport.isTablet}
            onMenuClick={() => setDrawerOpen(true)}
          />
          {/* Bottom padding reserves space for the floating ViewToggle
              pill (sits at bottom: 18, ~50px tall) so it can never
              overlap the last row of content. .page-pad already adds
              96px on pages that opt in; this catches pages that don't
              (Dashboard, etc.). Mobile gets its own reservation via
              body.has-mobile-nav rules. */}
          <div ref={pageRef} className="app-page" style={{
            flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0,
            paddingBottom: viewport.isMobile ? 0 : 80,
          }}>
            {/* Per-route error boundary keyed by URL so navigating away
                from a crashed route auto-resets the boundary (the user
                isn't stuck on the snag screen forever). Sidebar, topbar
                and viewport switcher remain interactive so they can
                pick a different tab without losing their session. */}
            <PageTransition pathname={location.pathname} mobile={viewport.isMobile}>
              <ErrorBoundary
                key={location.pathname}
                fallback={({ resetError, error }) => (
                  <RouteCrashInline error={error} resetError={resetError}/>
                )}>
                <Outlet />
              </ErrorBoundary>
            </PageTransition>
          </div>
        </main>
      </div>

      {viewport.isMobile && <MobileBottomNav />}
      {drawerExit.mounted && (
        <MobileDrawer direction={tweaks.direction} closing={drawerExit.closing} onClose={() => setDrawerOpen(false)} />
      )}

      {needsPaywall && <Paywall ctx={ctx} onRefresh={refresh}/>}
      {onHold && <AccountOnHold ctx={ctx}/>}
      <RequiredAnswersSheet enabled={answersEnabled} onOpenChange={setAnswersOpen}/>
      {!walled && <PullToRefresh onRefresh={refresh}/>}
      <OfflineBanner/>
      <OfflineSync/>

      {/* Super-admin preview escape: the wall is unskippable by design, so
          when it's been FORCED on for preview we surface a clear way back
          out (navigating to the bare path drops ?previewPaywall=1). Sits
          above the wall's z-index (200). Never rendered for a real wall. */}
      {previewPaywall && (
        <a href={location.pathname} style={{
          position: 'fixed', top: 14, right: 14, zIndex: 210,
          padding: '7px 12px', borderRadius: 999,
          background: 'var(--fg)', color: 'var(--page)',
          fontSize: 12.5, fontWeight: 600, textDecoration: 'none',
          boxShadow: 'var(--shadow)',
        }}>Exit paywall preview →</a>
      )}

      {showWalkthrough && (
        <Walkthrough onClose={() => {
          setWalkthroughOverride(false);
          // Strip ?walkthrough=1 from the URL so a refresh doesn't
          // re-open the tour after the user dismissed it.
          // (Through the router, so the app itself knows the flag is gone
          // and a later "Watch the welcome tour" counts as a new request.)
          if (walkthroughRequested) {
            const q = new URLSearchParams(window.location.search);
            q.delete('walkthrough');
            navigate({ pathname: window.location.pathname, search: q.toString() }, { replace: true });
          }
          refresh();
        }}/>
      )}

      {/* Exit interview: asked once after an owner cancels (the server says
          who is due). Shown over the paywall too, since a plan that has
          ended is exactly when they are back on this screen. A free trial
          that ran out is different: no pop-up over the subscribe screen,
          just a link on the paywall itself (Paywall.jsx). Never to an
          operator viewing as the owner, and not on top of the tour. */}
      <ExitInterviewSheet kind="cancel"
        due={!!ctx?.isOwner && !!ctx?.exitInterview?.due && ctx?.exitInterview?.kind === 'cancel' && !impersonating && !onHold && !showWalkthrough && !answersOpen}
        onDone={refresh}/>

      <CommandPalette/>
      <TermsAcceptModal owner={!!ctx?.isOwner}/>
      <PrivacyUpdateNotice/>
      {/* Ivy bubble - only render once the user is past the paywall and
          (when applicable) the walkthrough overlay isn't covering the
          screen. Otherwise the FAB peeks through the modal scrim. */}
      {/* The floating Ivy bubble is a web affordance; on the phone Ivy is a tab. */}
      {/* Not on phones: the bottom bar has an Ivy tab, and the floating
          button covered buttons and text at that width. */}
      {!walled && !answersOpen && !showWalkthrough && !native && !viewport.isMobile && <IvyDock/>}
      {/* Per-tab tutorial overlay. Reads activeTabId from TutorialProvider;
          renders nothing until a tab is opened (auto-trigger from Topbar
          on first visit, or manual via the (i) button). Gated on the paywall
          (like IvyDock above) so it can never cover the "Start your trial"
          wall — the tutorial appears once the owner is past it. */}
      {!walled && !answersOpen && <TutorialOverlay/>}
      {/* iOS: ask to turn on notifications once the owner is through the
          paywall and onboarding. Web asks via the dashboard card instead. */}
      <NativePushPrompt active={!walled && !answersOpen && !showWalkthrough && !tourDue && subActive && !!ctx?.owns?.onboardedAt}/>
      {!walled && !answersOpen && <ReviewPrompt/>}
    </div>
  );
}

// Inline fallback rendered inside the AppShell when a single business
// route (Dashboard, Clients, Calendar, Finance, etc.) crashes at render
// time. Sidebar + Topbar + ViewToggle stay live around it so the user
// can navigate to a different tab. Includes the actual error message so
// support can pinpoint the issue from a screenshot.
function RouteCrashInline({ error, resetError }) {
  // Auto-reload on stale-chunk error (deploy mid-session). Same as
  // FatalFallback in main.jsx and RouteCrash in App.jsx - every error
  // boundary path checks this so the user never lands on a snag
  // screen because of a content-hashed asset rotation.
  if (tryStaleChunkRecovery(error)) return null;
  const msg = (error && (error.message || String(error))) || 'unknown';
  return (
    <div style={{ padding: 32 }}>
      <div className="card" style={{ padding: 22, maxWidth: 580 }}>
        <div style={{
          fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 500,
          letterSpacing: '-0.02em', marginBottom: 8,
        }}>This tab couldn't load.</div>
        <div style={{ color: 'var(--muted)', fontSize: 13.5, lineHeight: 1.55, marginBottom: 12 }}>
          The rest of your workspace is still working - pick another tab,
          or try this one again.
        </div>
        <div style={{
          fontSize: 11.5, color: 'var(--muted-2)', background: 'var(--surface-2)',
          border: '1px solid var(--border)', borderRadius: 8,
          padding: '8px 10px', marginBottom: 14, fontFamily: 'ui-monospace, monospace',
          wordBreak: 'break-word',
        }}>
          {msg.slice(0, 280)}
        </div>
        <button onClick={resetError} className="btn btn-primary"
          style={{ padding: '8px 16px' }}>Try again</button>
      </div>
    </div>
  );
}
