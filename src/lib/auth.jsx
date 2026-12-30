// Auth context - holds the logged-in user and exposes sign-in / sign-up / sign-out.
import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { api } from './api.js';
import { getFormToken, clearFormToken, HONEYPOT_FIELD } from './formToken.js';
import { isNative } from './platform.js';
import { setNativeAuthToken, clearNativeAuthToken } from './nativeAuth.js';
import { clearMeCache, forgetLanding } from './landing.js';
import { clearDeviceCache, clearSiteHistory, readCache, writeCache } from './deviceCache.js';
import { clearOfflineData } from './offlineData.js';
import { logOutIap } from './iap.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from './legal.js';


// The signed-in user. `pv` tells the server which Privacy Policy version
// this build of the app carries, so it only asks someone to accept an
// updated policy from a build that can actually show it (an iPhone app
// from before the update keeps working and asks after it is updated).
// How long "Accept" may wait on the server before it says so and lets the
// person try again, instead of sitting on "Saving".
const ACCEPT_TIMEOUT_MS = 20000;
const ME_PATH = `/auth/me?pv=${encodeURIComponent(CURRENT_PRIVACY_VERSION)}&tv=${encodeURIComponent(CURRENT_TERMS_VERSION)}`;
const Ctx = createContext(null);

// Local hint that a session probably exists on this browser. RootRouter
// reads it to decide whether a cold "/" load should optimistically paint
// the marketing home (no hint → almost certainly signed out) instead of a
// blank "Loading…" while /auth/me round-trips. UX only - the server
// session cookie remains the sole source of truth for auth.
function stampSessionHint(signedIn) {
  try {
    if (signedIn) localStorage.setItem('ivy_signed_in', '1');
    else localStorage.removeItem('ivy_signed_in');
  } catch { /* private mode */ }
}

export function AuthProvider({ children }) {
  const [user, setUser]                 = useState(null);
  const [impersonating, setImpersonating] = useState(null);
  const [terms, setTerms]               = useState(null);
  const [privacy, setPrivacy]           = useState(null);
  // What this person accepted in this sitting, as confirmed by the server.
  // A later look at the account that is out of date ("still needs to
  // accept") must not put the prompt back up for something already recorded.
  const recorded = useRef({ userId: null, terms: null, privacy: null });
  const applyLegal = useCallback((r) => {
    let t = r?.terms || null; let p = r?.privacy || null;
    const mine = recorded.current.userId && recorded.current.userId === r?.user?.id;
    if (mine && t?.needsAcceptance && recorded.current.terms === t.currentVersion) {
      t = { ...t, needsAcceptance: false, canDefer: false, acceptedVersion: t.currentVersion };
    }
    if (mine && p?.needsAcknowledgement && recorded.current.privacy === p.currentVersion) {
      p = { ...p, needsAcknowledgement: false, acceptedVersion: p.currentVersion };
    }
    setTerms(t); setPrivacy(p);
  }, []);
  const [loading, setLoading]           = useState(true);

  useEffect(() => {
    let live = true;
    api.get(ME_PATH)
      .then((r) => {
        if (!live) return;
        setUser(r.user);
        setImpersonating(r.impersonating || null);
        applyLegal(r);
        stampSessionHint(!!r.user);
        // iPhone app: the signed-in user as /auth/me describes them, for a
        // launch with no signal (cleared with the rest of the device cache
        // at sign-out).
        if (r.user) writeCache('auth_user', r.user);
      })
      .catch((e) => {
        if (!live) return;
        // iPhone app with no signal: the session could not be checked, so
        // keep the owner who was signed in on this phone (from the last
        // /me the device kept) and open on the saved copy, instead of the
        // welcome screen. The server still decides every request.
        const cached = e?.status === 0 && isNative() ? (readCache('auth_user') || readCache('me')?.user || null) : null;
        if (cached?.id) { setUser(cached); stampSessionHint(true); return; }
        setUser(null); stampSessionHint(false);
      })
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, []);

  // After a sign-in, load the Terms / Privacy state the same way a page load
  // does. Without this, someone who signs in (rather than reopening the app)
  // never saw the "We updated our Privacy Policy" notice until they reloaded.
  const loadLegalState = useCallback(() => {
    api.get(ME_PATH)
      .then((r) => { applyLegal(r); })
      .catch(() => {});
  }, []);

  // Holds the native-only mfa token between /auth/login and the challenge.
  // (Web carries it in an httpOnly cookie the server sets on login.)
  const mfaTokenRef = useRef(null);
  // What the code step should offer: { methods: ['totp'|'email'], emailSent,
  // email (masked), emailError, retryAfterSeconds }. null = unknown (e.g. the
  // page was reloaded on /signin?mfa=1), and the step offers both.
  const [mfaInfo, setMfaInfo] = useState(null);
  const pickMfaInfo = (r) => (r ? {
    methods: Array.isArray(r.mfaMethods) ? r.mfaMethods : null,
    emailSent: !!r.mfaEmailSent,
    email: r.mfaEmail || null,
    emailError: r.mfaEmailError || null,
    retryAfterSeconds: r.mfaRetryAfterSeconds || null,
  } : null);

  const signIn = useCallback(async (email, password) => {
    const r = await api.post('/auth/login', { email, password });
    // Native shell: cookies do not survive the cross-origin hop, so the
    // server also returns the session token. Keep it on the device.
    if (isNative() && r?.token) await setNativeAuthToken(r.token);
    if (r.mfaRequired) {
      // Password OK but this account has 2FA on — hold here; the caller shows a
      // code screen and calls mfaChallenge().
      mfaTokenRef.current = r.mfaToken || null;
      const info = pickMfaInfo(r);
      setMfaInfo(info);
      return { mfaRequired: true, ...info };
    }
    clearMeCache(); clearDeviceCache();
    setUser(r.user);
    stampSessionHint(true);
    loadLegalState();
    return r.user;
  }, [loadLegalState]);

  // A password reset on a 2FA account ends at the same code step as login.
  // The reset page hands over the native-only token here before routing to
  // the sign-in screen with ?mfa=1.
  // `response` is the whole reset/restore reply, so the code step knows
  // whether a code was already emailed.
  const beginMfa = useCallback((mfaToken, response = null) => {
    mfaTokenRef.current = mfaToken || null;
    setMfaInfo(pickMfaInfo(response));
  }, []);

  // "Send a new code" / "Email me a code instead" on the code step. Throws
  // the server's error (429 carries retryAfterSeconds in err.details).
  const mfaSendEmailCode = useCallback(async () => {
    const r = await api.post('/auth/mfa/send-code', {
      ...(mfaTokenRef.current ? { mfaToken: mfaTokenRef.current } : {}),
    });
    setMfaInfo((prev) => ({ ...(prev || { methods: null }), emailSent: true, email: r.email || prev?.email || null, emailError: null }));
    return r;
  }, []);

  // Second factor: exchange a 6-digit code (authenticator app or emailed) or
  // a backup code for a real session.
  const mfaChallenge = useCallback(async (code) => {
    const r = await api.post('/auth/totp/challenge', {
      code,
      ...(mfaTokenRef.current ? { mfaToken: mfaTokenRef.current } : {}),
    });
    if (isNative() && r?.token) await setNativeAuthToken(r.token);
    mfaTokenRef.current = null;
    setMfaInfo(null);
    clearMeCache(); clearDeviceCache();
    setUser(r.user);
    stampSessionHint(true);
    loadLegalState();
    return r.user;
  }, [loadLegalState]);

  // mode: 'owner' (default - creates a workspace) or 'client' (no workspace,
  // claims existing client records by email match).
  // ref: optional affiliate code preserved from ?ref=CODE on the signup URL.
  // The Terms version is pinned at compile time on the client and
  // re-validated server-side; passing it explicitly creates an audit
  // trail tying the bytes the user actually saw to the row we
  // record.
  const signUp = useCallback(async (email, password, name, mode = 'owner', ref = null, consent = {}) => {
    // The person check: the signed page-open time, plus the hidden field
    // nobody fills (src/lib/formToken.js).
    const formToken = await getFormToken();
    const r = await api.post('/auth/signup', {
      email, password, name, mode, ref,
      formToken: formToken || undefined,
      [HONEYPOT_FIELD]: consent.note || '',
      // Email consent boxes on the sign-up form: account and service
      // emails (required) and marketing (optional).
      acceptedAccountEmails: consent.accountEmails === true,
      marketingOptIn: consent.marketing === true,
      // Businesses confirm they are not covered by HIPAA (Terms 6.8).
      hipaaConfirmation: consent.notHipaa === true,
      // The AuthPage checkbox says "I agree to the Terms and Privacy
      // Policy" - one click covers both. Send both versions so the
      // server can record an immutable acceptance row per document.
      acceptedTermsVersion: CURRENT_TERMS_VERSION,
      acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
      // Confirm-first: the server answers "check your email" whatever was
      // typed and never says whether the address already has an account
      // (api/_lib/signupTicket.js). The account is finished from the link
      // in that email (src/features/auth/CheckEmail.jsx).
      confirmFirst: true,
    });
    if (r?.checkEmail) {
      clearFormToken();
      // The ticket lets this browser be signed straight in when the link
      // is opened here, and lets the waiting screen see when it has been.
      try { if (r.ticket) localStorage.setItem('ivy_signup_ticket', r.ticket); } catch { /* private mode */ }
      try { localStorage.removeItem('ivy_skip_onboarding_until'); } catch { /* private mode */ }
      return r;
    }
    // Native shell: cookies do not survive the cross-origin hop, so the
    // server also returns the session token. Keep it on the device.
    clearFormToken();
    if (isNative() && r?.token) await setNativeAuthToken(r.token);
    // A brand-new account must ALWAYS be eligible for onboarding. The
    // onboarding-skip flag is per-browser, not per-account, so a stale one
    // left by a PREVIOUS account on this device (owner deleted + re-signed
    // up, or a shared device) would make RoleRouter wrongly bypass the
    // wizard. Clear it at account creation so a fresh owner always onboards.
    try { localStorage.removeItem('ivy_skip_onboarding_until'); } catch { /* private mode */ }
    clearMeCache(); clearDeviceCache();
    setUser(r.user);
    stampSessionHint(true);
    return r;
  }, []);

  // signOut({ everywhere: true }) is "Sign out everywhere" (Account,
  // Security): the server ends every session this account has, on every
  // device. That one must really happen, so if the server cannot be
  // reached it throws and this device stays signed in. The plain sign-out
  // below still follows it (a second, harmless request).
  const signOut = useCallback(async (opts) => {
    const everywhere = opts?.everywhere === true;
    // Release this device's notifications from the account first, while
    // the session is still valid: otherwise the next person to sign in on
    // this phone or browser would keep getting this account's pushes (and
    // their own registration would be refused as "token in use"). Never
    // throws and never waits more than a few seconds.
    // push.js is imported here on demand so the main bundle, which every
    // marketing visitor downloads, does not carry it; the signed-in shells
    // already loaded it, so this resolves at once.
    await import('./push.js').then((m) => m.detachPushForSignOut()).catch(() => {});
    if (everywhere) await api.post('/auth/logout', { everywhere: true });
    // Always clear local auth state even if the network call fails, so the
    // user is never stuck "logged in" with no feedback when offline / on a 5xx.
    try { await api.post('/auth/logout'); }
    finally {
      // Native: forget the token stored on the device, network or not.
      if (isNative()) await clearNativeAuthToken().catch(() => {});
      // Drop the RevenueCat customer as well, so the next account on this
      // device cannot inherit this owner's subscription.
      await logOutIap().catch(() => {});
      setUser(null); setImpersonating(null); setTerms(null); setPrivacy(null);
      recorded.current = { userId: null, terms: null, privacy: null };
      stampSessionHint(false);
      // Forget this account's role answer and remembered landing so the next
      // sign-in on this device starts from a clean slate.
      clearMeCache(); forgetLanding(); clearDeviceCache(); clearSiteHistory();
      // The iPhone app's offline copy (today's schedule, clients, recent
      // messages) and anything queued while offline go with the account.
      await clearOfflineData();
      // Don't let a per-browser onboarding-skip flag leak into whoever signs
      // in next on this device (e.g. after an account deletion).
      try { localStorage.removeItem('ivy_skip_onboarding_until'); } catch { /* private mode */ }
    }
  }, []);

  // Refresh the user (e.g. after email verification) so UI flips immediately.
  const refresh = useCallback(async () => {
    try {
      const r = await api.get(ME_PATH);
      setUser(r.user);
      setImpersonating(r.impersonating || null);
      applyLegal(r);
      // Local session hint: lets RootRouter render the marketing home
      // instantly for cold signed-out visitors (no hint) instead of a
      // blank "Loading…" while /auth/me round-trips. Purely a UX hint -
      // never trusted for auth decisions.
      try {
        if (r.user) localStorage.setItem('ivy_signed_in', '1');
        else localStorage.removeItem('ivy_signed_in');
      } catch { /* private mode */ }
      return r.user;
    } catch (e) {
      // No signal: not a sign-out. Keep whoever is signed in.
      if (e?.status === 0) return user;
      setUser(null);
      setImpersonating(null);
      setTerms(null); setPrivacy(null);
      return null;
    }
  }, [user]);

  // Auto-detect email verification that happens OUTSIDE this tab - the
  // verify link usually opens in a new tab (or gets clicked on the
  // user's phone), so this tab's user snapshot goes stale and the
  // "Confirm your email" banner never leaves. While the signed-in user
  // is unverified: re-check on focus/visibility, listen for the
  // cross-tab localStorage beacon the verify page writes, and poll
  // gently as a cross-device fallback. Tears down as soon as the user
  // is verified (or signed out).
  useEffect(() => {
    if (!user || user.email_verified_at) return undefined;
    const check = () => { refresh(); };
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    const onStorage = (e) => { if (e.key === 'ivy_email_verified_beacon') check(); };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('storage', onStorage);
    const iv = setInterval(check, 45000);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('storage', onStorage);
      clearInterval(iv);
    };
  }, [user?.id, user?.email_verified_at, refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  // A request came back "not signed in" while someone is signed in here:
  // the session ran out or was ended elsewhere. Check with the server, and
  // if it agrees, sign out here too (RequireAuth then shows the sign-in
  // page, which sends the person back to where they were) and leave a note
  // for that page to explain what happened.
  useEffect(() => {
    if (!user) return undefined;
    let checking = false;
    const onUnauthorized = async () => {
      if (checking) return;
      checking = true;
      try {
        const still = await refresh();
        if (!still) { try { sessionStorage.setItem('ivy_signed_out_note', '1'); } catch { /* private mode */ } }
      } finally { checking = false; }
    };
    window.addEventListener('ivy:unauthorized', onUnauthorized);
    return () => window.removeEventListener('ivy:unauthorized', onUnauthorized);
  }, [user?.id, refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  // Records the user's acceptance of the current Terms version.
  // Server gates by version, then writes both an immutable
  // legal_acceptances row and the denormalized users.terms_version
  // snapshot. After it returns, refresh /api/auth/me so the
  // mustAcceptTerms flag flips off.
  const acceptCurrentTerms = useCallback(async ({ hipaaConfirmation = false } = {}) => {
    const done = await api.post('/me/accept-terms', { version: CURRENT_TERMS_VERSION, hipaaConfirmation: hipaaConfirmation === true }, { timeoutMs: ACCEPT_TIMEOUT_MS });
    // The prompt's checkbox reads "Terms of Service and Privacy Policy" and
    // links to both, so when both were updated one answer records both,
    // instead of asking the same person twice in a row.
    let privacyDone = null;
    if (privacy?.needsAcknowledgement) {
      privacyDone = await api.post('/me/accept-terms', { document: 'privacy', version: CURRENT_PRIVACY_VERSION }, { timeoutMs: ACCEPT_TIMEOUT_MS }).catch(() => null);
    }
    // The server said "recorded": that is the answer, so the prompt closes
    // now. It used to wait for a second look at the account, and when that
    // look came back out of date (or never came back) the prompt sat on
    // "Saving" for good.
    recorded.current = { userId: user?.id || null, terms: CURRENT_TERMS_VERSION, privacy: privacyDone ? CURRENT_PRIVACY_VERSION : (recorded.current.userId === user?.id ? recorded.current.privacy : null) };
    setTerms((t) => (t ? { ...t, needsAcceptance: false, canDefer: false, acceptedVersion: CURRENT_TERMS_VERSION, acceptedAt: done?.acceptedAt || new Date().toISOString() } : t));
    if (privacyDone) setPrivacy((p) => (p ? { ...p, needsAcknowledgement: false, acceptedVersion: CURRENT_PRIVACY_VERSION, acceptedAt: privacyDone.acceptedAt || new Date().toISOString() } : p));
    refresh();
  }, [refresh, privacy?.needsAcknowledgement, user?.id]);

  // Acknowledges the current Privacy Policy after an update notice.
  const acknowledgePrivacy = useCallback(async () => {
    const done = await api.post('/me/accept-terms', { document: 'privacy', version: CURRENT_PRIVACY_VERSION }, { timeoutMs: ACCEPT_TIMEOUT_MS });
    recorded.current = { userId: user?.id || null, terms: recorded.current.userId === user?.id ? recorded.current.terms : null, privacy: CURRENT_PRIVACY_VERSION };
    setPrivacy((p) => (p ? { ...p, needsAcknowledgement: false, acceptedVersion: CURRENT_PRIVACY_VERSION, acceptedAt: done?.acceptedAt || new Date().toISOString() } : p));
    refresh();
  }, [refresh, user?.id]);

  return (
    <Ctx.Provider value={{
      user, loading, signIn, mfaChallenge, beginMfa, mfaInfo, mfaSendEmailCode, signUp, signOut, refresh, impersonating,
      terms,
      mustAcceptTerms: !!(user && terms?.needsAcceptance),
      privacyAlsoUpdated: !!(user && terms?.needsAcceptance && privacy?.needsAcknowledgement),
      privacy,
      privacyUpdatePending: !!(user && privacy?.needsAcknowledgement && !terms?.needsAcceptance),
      acknowledgePrivacy,
      acceptCurrentTerms,
    }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>');
  return v;
}
