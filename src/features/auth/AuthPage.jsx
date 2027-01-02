// Shared Sign In / Sign Up screen. `mode` prop toggles between them.
import React, { useEffect, useState } from 'react';
import LegalLink from '../../components/LegalLink.jsx';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { safeInternalPath } from '../../lib/safeHref.js';
import { primeFormToken, HONEYPOT_FIELD } from '../../lib/formToken.js';
import AuthShell from './AuthShell.jsx';
import CheckEmail from './CheckEmail.jsx';
import { FLAGS } from '../../lib/featureFlags.js';
import { HIPAA_CONFIRMATION_TEXT } from '../../lib/legal.js';

export default function AuthPage({ mode = 'signin' }) {
  const { signIn, signUp } = useAuth();
  const nav       = useNavigate();
  const location  = useLocation();
  // Post-auth destination. RequireAuth passes state.from; invite links pass
  // ?next=. Previously both were discarded (always nav('/')), so deep links
  // and group invites dead-ended on the dashboard. Only same-origin absolute
  // paths are honored - anything with a scheme or protocol-relative form is
  // rejected to prevent open redirects.
  const nextTarget = (() => {
    const qs = new URLSearchParams(location.search).get('next');
    const cand = location.state?.from || qs;
    // safeInternalPath also refuses the backslash and tab spellings of
    // another website ("/\\evil.example"), which the old check let through.
    return safeInternalPath(cand);
  })();
  // ?ref=CODE survives all the way to the signup POST so affiliate
  // attribution lands. Lowercased keys handled server-side; only
  // honored on the signup path.
  // ?email= prefills the address (client-invite links carry it) and
  // ?mode=client preselects the client role so an invited client claims
  // their portal instead of creating a business workspace.
  const params    = new URLSearchParams(location.search);
  const refCode   = params.get('ref');
  const [email,    setEmail]    = useState(params.get('email') || '');
  const [password, setPassword] = useState('');
  const [name,     setName]     = useState('');
  // Typed referral code for owners who did not arrive through a ?ref=
  // link (the iPhone app has no link to tap). Hidden when ?ref= is present.
  const [refInput, setRefInput] = useState('');
  const [role,     setRole]     = useState(params.get('mode') === 'client' ? 'client' : 'owner'); // 'owner' | 'client'
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  // Email consent: account and service emails (required) and marketing
  // (optional, unticked by default). The server records both.
  const [acceptedEmails, setAcceptedEmails] = useState(false);
  // Businesses only: not covered by HIPAA, no protected health information.
  const [notHipaa, setNotHipaa] = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [busy, setBusy]   = useState(false);
  // ?mfa=1: a password reset on a 2FA account lands here for the code step.
  const [mfaStep, setMfaStep] = useState(params.get('mfa') === '1');
  const [err,  setErr]    = useState(null);
  // Set by the app when a session ran out mid-use (src/lib/auth.jsx).
  const [signedOutNote] = useState(() => {
    try { const v = sessionStorage.getItem('ivy_signed_out_note') === '1'; sessionStorage.removeItem('ivy_signed_out_note'); return v; }
    catch { return false; }
  });
  // When signup succeeds but the welcome / verification email failed to
  // send, we hold the user on this screen with an explicit notice +
  // continue button rather than redirecting silently (the old
  // ?emailIssue param was never read anywhere).
  const [emailWarn, setEmailWarn] = useState(null);
  // After the sign-up form: waiting for the link in the email to be opened.
  const [pending, setPending] = useState(null);   // { ticket }
  // The field nobody sees: a person leaves it empty, a form-filling
  // script does not (src/lib/formToken.js).
  const [hp, setHp] = useState('');

  const isSignUp = mode === 'signup';
  // Start the person check's clock when the sign-up form appears.
  useEffect(() => { if (isSignUp) primeFormToken(); }, [isSignUp]);
  // Sign-in and sign-up are one component, so moving between them keeps
  // its state: pick up ?mode=client when the address changes, not only on
  // first load.
  const modeParam = params.get('mode');
  useEffect(() => { if (modeParam === 'client') setRole('client'); }, [modeParam]);

  // The "Sign in" / "Create an account" link under the form keeps where the
  // person was headed. A client who came from a booking page's "Manage or
  // cancel" (?next=/me/bookings) used to land on the business sign-up, with
  // its free trial, and no way back to their booking.
  const switchTo = (path) => {
    const q = new URLSearchParams();
    if (nextTarget) q.set('next', nextTarget);
    const clientBound = params.get('mode') === 'client' || /^\/me(\/|$|\?)/.test(nextTarget || '');
    if (clientBound) q.set('mode', 'client');
    if (refCode) q.set('ref', refCode);
    const qs = q.toString();
    return qs ? `${path}?${qs}` : path;
  };

  const canSubmit = !busy
    && (!isSignUp
      || (name.trim().length > 0 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && password.length >= 8 && acceptedTerms && acceptedEmails && (role !== 'owner' || notHipaa)));

  const sendSignUp = () => {
    const typedRef = refInput.trim() ? refInput.trim().toUpperCase() : null;
    return signUp(email, password, name.trim(), role, refCode || (role === 'owner' ? typedRef : null),
      { accountEmails: acceptedEmails, marketing: marketingOptIn, note: hp, notHipaa: role === 'owner' && notHipaa });
  };

  const submit = async (e) => {
    e.preventDefault();
    setErr(null);
    if (isSignUp) {
      if (!name.trim()) { setErr('Please share your name'); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setErr('Please enter a valid email address'); return; }
      if (password.length < 8) { setErr('Password must be at least 8 characters'); return; }
      if (!acceptedTerms) {
        setErr('You must accept the Terms of Service and Privacy Policy to continue.');
        return;
      }
      if (!acceptedEmails) {
        setErr('Please agree to receive emails about your account and the service to continue.');
        return;
      }
      if (role === 'owner' && !notHipaa) {
        setErr('Please confirm that your business is not subject to HIPAA to continue.');
        return;
      }
    }
    setBusy(true);
    try {
      if (isSignUp) {
        // The signup endpoint returns { user, emailErrors? }. If
        // emailErrors is set, the welcome / verification email didn't
        // go out - hold the user here with an explicit notice + a
        // continue button so they know to resend from their account,
        // instead of redirecting silently.
        const r = await sendSignUp();
        if (r?.checkEmail) { setPending({ ticket: r.ticket || null }); return; }
        if (r?.emailErrors) {
          setEmailWarn(role === 'client' ? '/me' : '/');
          return;
        }
        nav(nextTarget || (role === 'client' ? '/me' : '/'), { replace: true });
      } else {
        const res = await signIn(email, password);
        // 2-step on this account → show the code step instead of landing.
        if (res?.mfaRequired) { setMfaStep(true); return; }
        // For sign-in we let RoleRouter (in AppShell entry) figure out where
        // to land - pushing to '/' triggers it - unless the user arrived
        // with an explicit destination (deep link / invite).
        nav(nextTarget || '/', { replace: true });
      }
    } catch (ex) {
      // Wrong credentials come back as a 401. Say so plainly - and say
      // "email or password", not just "password": confirming that an
      // email exists would let anyone probe which addresses have accounts.
      // The server's own words carry the attempts-left count and the
      // 60-minute lock; it never confirms whether the email exists.
      if ((ex.status === 401 || ex.status === 429) && mode === 'signin') setErr(ex.details?.error || ex.message || 'Incorrect email or password.');
      else if (ex.status === 0) setErr(ex.message);
      else setErr(ex.message || 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  // Sign-up sent: the account is finished from the link in the email.
  if (pending) {
    return (
      <AuthShell>
        <CheckEmail
          email={email.trim()} password={password} ticket={pending.ticket}
          onResend={async () => { const r = await sendSignUp(); if (r?.checkEmail) setPending({ ticket: r.ticket || null }); }}
          onBack={() => { setPending(null); setErr(null); }}
          onDone={() => nav(nextTarget || (role === 'client' ? '/me' : '/'), { replace: true })}/>
      </AuthShell>
    );
  }

  // Second-factor step: shown after a correct password for a 2-step account.
  if (mfaStep) {
    return (
      <MfaStep
        onDone={() => nav(nextTarget || '/', { replace: true })}
        onBack={() => { setMfaStep(false); setErr(null); }}/>
    );
  }

  return (
    <AuthShell>
      <form onSubmit={submit} className="card auth-card" style={{
        width: '100%', maxWidth: 420, padding: 32,
        display: 'flex', flexDirection: 'column', gap: 18,
      }}>
        {isSignUp && (
          <div aria-hidden="true" style={{ position: 'absolute', left: '-9999px', top: 'auto', width: 1, height: 1, overflow: 'hidden' }}>
            <label>Leave this empty
              <input type="text" name={HONEYPOT_FIELD} tabIndex={-1} autoComplete="off" value={hp} onChange={(e) => setHp(e.target.value)}/>
            </label>
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{
            width: 34, height: 34, borderRadius: 8,
            background: '#042b25', overflow: 'hidden',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <img src="/icon-512.png" alt="" draggable="false" style={{ width: '100%', height: '100%', display: 'block' }}/>
          </div>
          <div>
            <div style={{ fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 500, letterSpacing: '-0.01em' }}>Ivy</div>
            <div className="metric-label auth-tagline" style={{ fontSize: 10, marginTop: 2 }}>All-in-one for solopreneurs</div>
          </div>
        </div>

        <div>
          <h1 className="page-title" style={{ margin: 0, fontSize: 26 }}>
            {isSignUp
              ? (role === 'client' ? 'Create your client account' : 'Create your account')
              : 'Welcome back'}
          </h1>
          <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)' }}>
            {isSignUp
              ? (role === 'client'
                ? 'See your bookings, invoices, and messages in one place - free.'
                : 'Your workspace is ready in under a minute. $0 today.')
              : 'Sign in to pick up where you left off.'}
          </p>
        </div>

        {/* Business or client: asked up front, in plain words, because the two
            accounts open different apps. (A small link under the form used
            to be the only way to pick "client", and people missed it.) */}
        {isSignUp && (
          <div role="radiogroup" aria-label="What kind of account do you need?"
            style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            {[
              ['owner', 'I run a business'],
              ['client', 'I\u2019m a client'],
            ].map(([k, title]) => {
              const on = role === k;
              return (
                <button key={k} type="button" role="radio" aria-checked={on} data-role-choice={k}
                  onClick={() => setRole(k)}
                  style={{
                    display: 'flex', alignItems: 'center', textAlign: 'left', minHeight: 48,
                    padding: '11px 12px', borderRadius: 12, cursor: 'pointer', font: 'inherit',
                    background: on ? 'var(--accent-soft)' : 'var(--surface)',
                    border: `2px solid ${on ? 'var(--accent)' : 'var(--border-strong)'}`,
                    color: 'var(--fg)',
                  }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 14.5, fontWeight: 650 }}>
                    <span aria-hidden="true" style={{
                      width: 15, height: 15, borderRadius: 99, flexShrink: 0, boxSizing: 'border-box',
                      border: `2px solid ${on ? 'var(--accent)' : 'var(--muted)'}`,
                      background: on ? 'var(--accent)' : 'transparent',
                      boxShadow: on ? 'inset 0 0 0 2.5px var(--accent-soft)' : 'none',
                    }}/>
                    {title}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {isSignUp && (
          <Field label="Your name">
            <input value={name} onChange={(e) => setName(e.target.value)}
              required minLength={1}
              autoComplete="name" style={inputS} />
          </Field>
        )}
        {isSignUp && role === 'owner' && !refCode && FLAGS.referrals && (
          <Field label="Referral code (optional)">
            <input value={refInput} onChange={(e) => setRefInput(e.target.value.toUpperCase())}
              placeholder="A friend's code, if you have one"
              maxLength={40} autoComplete="off" autoCapitalize="characters"
              spellCheck={false} style={{ ...inputS, textTransform: 'uppercase' }} />
          </Field>
        )}
        <Field label="Email">
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" style={inputS} />
        </Field>
        <Field label={isSignUp ? 'Password (8+ characters)' : 'Password'}>
          <PasswordInput value={password} onChange={setPassword}
            required minLength={isSignUp ? 8 : undefined}
            autoComplete={isSignUp ? 'new-password' : 'current-password'}/>
        </Field>
        {!isSignUp && (
          <div style={{ marginTop: -8, textAlign: 'right' }}>
            <Link to="/forgot-password" style={{ fontSize: 13, color: 'var(--accent)', fontWeight: 500 }}>
              Forgot your password?
            </Link>
          </div>
        )}

        {/* Required-acceptance checkbox on signup. Server enforces the
            same requirement and refuses the POST without it; this is
            the soft guard. The checked statement still includes the
            explicit "informational tools, not professional advice"
            acknowledgment (so assent to it stays affirmative); the
            longer responsibility wording lives in the fine print below
            the button, still on-screen at the moment of signup. */}
        {isSignUp && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <ConsentBox checked={acceptedTerms} onChange={setAcceptedTerms} testId="consent-terms">
              I agree to the{' '}
              <LegalLink to="/terms" style={{ color: 'var(--accent)', fontWeight: 600 }}>Terms of Service</LegalLink>{' '}and{' '}
              <LegalLink to="/privacy" style={{ color: 'var(--accent)', fontWeight: 600 }}>Privacy Policy</LegalLink>,
              and I understand Ivy provides informational tools - not
              financial, legal, or tax advice.
            </ConsentBox>
            {role === 'owner' && (
              <ConsentBox checked={notHipaa} onChange={setNotHipaa} testId="consent-hipaa">
                {HIPAA_CONFIRMATION_TEXT}
              </ConsentBox>
            )}
            <ConsentBox checked={acceptedEmails} onChange={setAcceptedEmails} testId="consent-account-emails">
              I agree to receive emails from Ivy about my account and the service.
            </ConsentBox>
            <ConsentBox checked={marketingOptIn} onChange={setMarketingOptIn} optional testId="consent-marketing">
              Send me tips, product news and offers from Ivy.{' '}
              <span style={{ color: 'var(--muted)' }}>(Optional)</span>
            </ConsentBox>
          </div>
        )}

        {signedOutNote && mode === 'signin' && !err && (
          <div role="status" style={{
            padding: '8px 12px', borderRadius: 8,
            background: 'var(--surface-2)', border: '1px solid var(--border-strong)',
            color: 'var(--fg-2)', fontSize: 12.5, lineHeight: 1.45,
          }}>You were signed out. Sign in again to pick up where you left off.</div>
        )}

        {err && (
          <div style={{
            padding: '8px 12px', borderRadius: 8,
            background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
            color: 'var(--danger)', fontSize: 12.5,
          }}>{err}</div>
        )}
        {err && !isSignUp && (
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: -8 }}>
            Just signed up? Open the link in the email we sent you first.
          </div>
        )}

        {emailWarn && (
          <div style={{
            padding: '12px 14px', borderRadius: 10,
            background: 'var(--surface-2)', border: '1px solid var(--border-strong)',
            fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.55,
            display: 'flex', flexDirection: 'column', gap: 10,
          }}>
            <span>
              Your account is ready, but we couldn&apos;t send your confirmation
              email just now. You can resend it anytime from your account page
              (check your spam folder too).
            </span>
            <button type="button" className="btn btn-primary"
              onClick={() => nav(emailWarn, { replace: true })}
              style={{ justifyContent: 'center', padding: '10px 14px' }}>
              Continue <Icons.Arrow size={13} sw={2}/>
            </button>
          </div>
        )}

        {!emailWarn && (
        <button className="btn btn-primary" type="submit" disabled={!canSubmit}
          style={{ justifyContent: 'center', padding: '12px 14px', opacity: !canSubmit ? 0.6 : 1 }}>
          {busy ? 'Working…' : (isSignUp ? 'Create account' : 'Sign in')}
          {!busy && <Icons.Arrow size={14} sw={2} />}
        </button>
        )}
        {!emailWarn && isSignUp && !canSubmit && !busy && (
          <div style={{ fontSize: 12, color: 'var(--muted)', textAlign: 'center', marginTop: -4 }}>
            Fill in your name, email and password, and check the {role === 'owner' ? 'three' : 'two'} required boxes above.
          </div>
        )}

        {isSignUp && role === 'owner' && (
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
            fontSize: 12, color: 'var(--muted)',
          }}>
            <Icons.Check size={12} sw={2.4} stroke="var(--ok)"/>
            $0 today · 14-day free trial · Card needed to start · Cancel anytime
          </div>
        )}

        <div style={{ fontSize: 13, color: 'var(--muted)', textAlign: 'center' }}>
          {isSignUp ? (
            <>Already have an account? <Link to={switchTo('/signin')} style={{ color: 'var(--accent)' }}>Sign in</Link></>
          ) : (
            <>New here? <Link to={switchTo('/signup')} style={{ color: 'var(--accent)' }}>Create an account</Link></>
          )}
        </div>

        {isSignUp && role === 'owner' && (
          <div style={{ fontSize: 11, color: 'var(--muted)', textAlign: 'center', lineHeight: 1.5 }}>
            You&apos;re responsible for your own business decisions - consult a
            qualified professional for material ones.
          </div>
        )}
      </form>
    </AuthShell>
  );
}

// The code step after a correct password (or a password reset / restore) on
// an account with 2-step verification. Accounts with an authenticator app
// start on the app; email-only accounts already have a code in their inbox
// (the server sent it at sign-in). Both can switch, and a backup code works
// in the same box.
const RESEND_COOLDOWN = 30;

function MfaStep({ onDone, onBack }) {
  const { mfaChallenge, mfaInfo, mfaSendEmailCode } = useAuth();
  const methods = mfaInfo?.methods || null; // null = unknown (page reloaded)
  const hasApp = !methods || methods.includes('totp');
  const hasEmail = !methods || methods.includes('email');
  const [mode, setMode] = useState(() => (methods && !methods.includes('totp') ? 'email' : 'app'));
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState(mfaInfo?.emailError || null);
  const [note, setNote] = useState(null);
  const [emailTo, setEmailTo] = useState(mfaInfo?.email || null);
  const [sentOnce, setSentOnce] = useState(!!mfaInfo?.emailSent);
  // Seconds until "Send a new code" is allowed again.
  const [wait, setWait] = useState(() => {
    if (mfaInfo?.emailSent) return RESEND_COOLDOWN;
    const ra = mfaInfo?.retryAfterSeconds;
    return ra && ra < 120 ? ra : 0;
  });

  useEffect(() => {
    if (wait <= 0) return undefined;
    const t = setTimeout(() => setWait((w) => Math.max(0, w - 1)), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const send = async () => {
    if (sending || wait > 0) return;
    setErr(null); setNote(null); setSending(true);
    try {
      const r = await mfaSendEmailCode();
      setEmailTo(r.email || emailTo);
      setSentOnce(true);
      setMode('email');
      setCode('');
      setNote(r.email ? `New code sent to ${r.email}.` : 'New code sent.');
      setWait(r.cooldownSeconds || RESEND_COOLDOWN);
    } catch (ex) {
      const ra = ex.details?.retryAfterSeconds;
      if (ex.status === 429 && ra && ra < 120) setWait(ra);
      setErr(ex.message || 'Could not send a code.');
    } finally { setSending(false); }
  };

  const submit = async (e) => {
    e.preventDefault();
    setErr(null); setNote(null);
    const c = code.replace(/\s+/g, '');
    if (!c) { setErr('Enter your 6-digit code, or a backup code.'); return; }
    setBusy(true);
    try {
      await mfaChallenge(c);
      onDone();
    } catch (ex) {
      setErr(ex.message || "That code didn't match.");
      setBusy(false);
    }
  };

  let intro;
  if (mode === 'email') {
    intro = sentOnce
      ? <>We emailed a 6-digit code{emailTo ? <> to <strong style={{ color: 'var(--fg)' }}>{emailTo}</strong></> : null}. It works for 10 minutes. If you do not see it, check your spam folder.</>
      : <>We will email a 6-digit code to the address on your account. Enter it here.</>;
  } else {
    intro = methods
      ? <>Enter the 6-digit code from your authenticator app.</>
      : <>Enter the 6-digit code from your authenticator app, or ask for one by email.</>;
  }

  const linkBtn = {
    color: 'var(--accent)', fontWeight: 550, padding: '4px 0', font: 'inherit', fontSize: 13,
    cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3, background: 'none', border: 0,
  };
  const linkOff = { color: 'var(--muted)', cursor: 'default', textDecoration: 'none' };
  const cooling = sending || wait > 0;

  return (
    <AuthShell>
      <form onSubmit={submit} className="card auth-card" style={{
        width: '100%', maxWidth: 420, padding: 32,
        display: 'flex', flexDirection: 'column', gap: 18,
      }}>
        <div>
          <h1 className="page-title" style={{ margin: 0, fontSize: 24 }}>2-step verification</h1>
          <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)', lineHeight: 1.55 }}>{intro}</p>
        </div>
        <Field label={mode === 'email' ? 'Code from your email' : 'Verification code'}>
          <input value={code} onChange={(e) => setCode(e.target.value)}
            autoFocus inputMode={mode === 'email' ? 'numeric' : 'text'} autoComplete="one-time-code"
            placeholder="123456" style={{ ...inputS, letterSpacing: 2 }} />
        </Field>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: -10 }}>
          Lost access? A backup code works here too.
        </div>
        {note && !err && <div style={{ fontSize: 12.5, color: 'var(--ok)' }}>{note}</div>}
        {err && <div role="alert" style={{ fontSize: 12.5, color: 'var(--danger)' }}>{err}</div>}
        <button type="submit" className="btn btn-primary" disabled={busy}
          style={{ justifyContent: 'center' }}>
          {busy ? 'Verifying…' : 'Verify and sign in'}
        </button>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
          {mode === 'email' && (
            <button type="button" onClick={send} disabled={cooling} style={{ ...linkBtn, ...(cooling ? linkOff : {}) }}>
              {sending ? 'Sending…' : wait > 0 ? `Send a new code in ${wait}s` : (sentOnce ? 'Send a new code' : 'Email me a code')}
            </button>
          )}
          {mode === 'app' && hasEmail && (
            <button type="button" onClick={send} disabled={cooling} style={{ ...linkBtn, ...(cooling ? linkOff : {}) }}>
              {sending ? 'Sending…' : wait > 0 ? `Email me a code instead (${wait}s)` : 'Email me a code instead'}
            </button>
          )}
          {mode === 'email' && hasApp && (
            <button type="button" onClick={() => { setMode('app'); setErr(null); setNote(null); setCode(''); }} style={linkBtn}>
              Use my authenticator app instead
            </button>
          )}
        </div>
        <button type="button" onClick={onBack}
          className="btn btn-ghost" style={{ justifyContent: 'center' }}>
          Back
        </button>
      </form>
    </AuthShell>
  );
}

const inputS = {
  width: '100%',
  padding: '12px 12px',
  borderRadius: 10,
  border: '1px solid var(--border-strong)',
  background: 'var(--surface)',
  outline: 'none',
  // 16px minimum: any inline font-size below 16 defeats the global
  // mobile anti-zoom rule (global.css) and makes iOS Safari zoom the
  // viewport on focus - the worst possible jank mid-signup.
  fontSize: 16,
  color: 'var(--fg)',
};

// One sign-up checkbox row. The two required boxes share the strong
// border; the optional marketing box is lighter so it reads as a choice.
function ConsentBox({ checked, onChange, optional = false, testId, children }) {
  return (
    <label data-testid={testId} style={{
      display: 'flex', alignItems: 'flex-start', gap: 10,
      padding: '12px 14px', borderRadius: 10,
      background: optional ? 'transparent' : 'var(--surface-2)',
      border: `1px solid ${optional ? 'var(--border)' : 'var(--border-strong)'}`,
      fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.55, cursor: 'pointer',
    }}>
      <input type="checkbox" checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ marginTop: 3, flexShrink: 0, width: 18, height: 18 }}/>
      <span>{children}</span>
    </label>
  );
}

function Field({ label, children }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={{ fontSize: 12, fontWeight: 550, color: 'var(--fg-2)' }}>{label}</span>
      {children}
    </label>
  );
}

// (Business or client is chosen with the two cards at the top of the
// sign-up form. For a while it was only a small text link under the form;
// clients missed it and created business accounts. ?mode=client deep
// links still preselect the client card.)

// Password input with a show/hide eye toggle.
// `invalid` adds a red border so it can be used for the "doesn't match" state.
export function PasswordInput({ value, onChange, invalid, ...rest }) {
  const [show, setShow] = useState(false);
  return (
    <div style={{ position: 'relative' }}>
      <input
        type={show ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...rest}
        style={{
          ...inputS,
          paddingRight: 40,
          borderColor: invalid ? 'var(--danger)' : 'var(--border-strong)',
        }}
      />
      <button type="button"
        onClick={() => setShow((s) => !s)}
        title={show ? 'Hide password' : 'Show password'}
        aria-label={show ? 'Hide password' : 'Show password'}
        tabIndex={-1}
        style={{
          position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
          padding: 6, borderRadius: 6, color: 'var(--muted)',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          cursor: 'pointer',
        }}>
        {show ? <Icons.EyeOff size={16}/> : <Icons.Eye size={16}/>}
      </button>
    </div>
  );
}
