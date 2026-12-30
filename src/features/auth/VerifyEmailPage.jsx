// /verify-email?token=... - confirms email and bounces to dashboard.
// Works for both signed-in and signed-out users (the token is the proof).
//
// Idempotent: if the link was already consumed by an email-security
// prefetch (Outlook Safe Links, Apple Mail link preview, etc.) the
// server returns 200 with alreadyVerified: true and we render success.
// Only a TRULY invalid or expired link reaches the error state below.
//
// Opening the link proves the inbox, not who made the account. Anywhere
// but the browser or app that signed up (or one signed in to the account)
// the server answers 403 `password_required` and confirms nothing; this
// page then asks for the password the account was created with, and
// points someone who does not have it to "reset your password"
// (api/auth/verify-email.js).
import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams, useNavigate } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { api } from '../../lib/api.js';
import AuthShell from './AuthShell.jsx';
import { isNative } from '../../lib/platform.js';
import { setNativeAuthToken } from '../../lib/nativeAuth.js';

export default function VerifyEmailPage() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { refresh, user } = useAuth();
  const token = params.get('token') || '';

  const [status, setStatus] = useState('verifying'); // 'verifying' | 'password' | 'ok' | 'already' | 'confirmed' | 'error'
  const [errMsg, setErrMsg] = useState(null);
  const [confirmedEmail, setConfirmedEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pwErr, setPwErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const liveRef = useRef(true);
  useEffect(() => { liveRef.current = true; return () => { liveRef.current = false; }; }, []);
  // Guard against React StrictMode firing the effect twice on mount
  // (dev) or a tab visibility flicker re-triggering it. The token is
  // single-use; a second POST would consume the just-issued idempotent
  // success and confuse the state machine.
  const sentRef = useRef(false);

  // One attempt at the link. `typed` is the password, when the page had to
  // ask for it.
  const attempt = async (typed) => {
    // The ticket from a sign-up made in this browser (if any): with it, the
    // server signs this browser straight in when the link finishes the
    // account (api/auth/verify-email.js).
    let ticket = null;
    try { ticket = localStorage.getItem('ivy_signup_ticket'); } catch { /* private mode */ }
    try {
      const r = await api.post('/auth/verify-email', { token, ticket: ticket || undefined, password: typed || undefined });
      if (!liveRef.current) return;
      if (r?.confirmed) { try { localStorage.removeItem('ivy_signup_ticket'); } catch { /* private mode */ } }
      // Finished a new account from somewhere other than where it was
      // started (another phone, the Mail app's browser): confirmed, and
      // the place it was started carries on by itself.
      if (r?.confirmed && !r.signedIn) { setConfirmedEmail(r.user?.email || ''); setStatus('confirmed'); return; }
      if (r?.confirmed && r.token && isNative()) await setNativeAuthToken(r.token);
      // Beacon other open tabs (the dashboard that showed the banner)
      // so their auth providers re-fetch instantly instead of waiting
      // for the next focus/poll cycle.
      try { localStorage.setItem('ivy_email_verified_beacon', String(Date.now())); } catch { /* private mode */ }
      await refresh();
      setStatus(r?.alreadyVerified ? 'already' : 'ok');
      setTimeout(() => liveRef.current && nav('/', { replace: true }), 1800);
    } catch (e) {
      if (!liveRef.current) return;
      const code = e.details?.code;
      if (code === 'password_required' || code === 'wrong_password' || (typed && e.status === 429)) {
        // Nothing was confirmed. Ask for (or ask again for) the password.
        if (e.details?.email) setConfirmedEmail(e.details.email);
        setPwErr(code === 'password_required' ? null : (e.message || 'That did not work. Try again in a minute.'));
        setStatus('password');
        return;
      }
      setStatus('error');
      setErrMsg(e.message || 'This link is invalid or has expired');
    }
  };

  useEffect(() => {
    if (!token) { setStatus('error'); setErrMsg('Missing verification token'); return; }
    if (sentRef.current) return;
    sentRef.current = true;
    attempt(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const submitPassword = async (e) => {
    e.preventDefault();
    if (busy || !password) return;
    setBusy(true); setPwErr(null);
    try { await attempt(password); } finally { if (liveRef.current) setBusy(false); }
  };

  return (
    <AuthShell>
      <div className="card" style={{
        width: '100%', maxWidth: 420, padding: 32,
        display: 'flex', flexDirection: 'column', gap: 18, textAlign: 'center',
      }}>
        <Brand center />
        {status === 'verifying' && (
          <>
            <h1 className="page-title" style={{ margin: 0, fontSize: 24 }}>Confirming your email…</h1>
            <p style={{ margin: 0, color: 'var(--muted)', fontSize: 13 }}>One moment.</p>
          </>
        )}
        {status === 'password' && (
          <form onSubmit={submitPassword} style={{ display: 'flex', flexDirection: 'column', gap: 14, textAlign: 'left' }}>
            <h1 className="page-title" style={{ margin: 0, fontSize: 24, textAlign: 'center' }}>One more step</h1>
            <p style={{ margin: 0, color: 'var(--fg-2)', fontSize: 13.5, lineHeight: 1.55, textAlign: 'center' }}>
              To finish confirming {confirmedEmail ? <strong style={{ overflowWrap: 'anywhere' }}>{confirmedEmail}</strong> : 'your email'}, enter the password you chose when you signed up.
            </p>
            <input className="input" type="password" autoComplete="current-password" value={password}
              onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password"
              style={{ fontSize: 16 }} required autoFocus/>
            {pwErr && <div role="alert" style={{ fontSize: 13, color: 'var(--danger)', lineHeight: 1.5 }}>{pwErr}</div>}
            <button type="submit" className="btn btn-primary" disabled={busy || !password}
              style={{ justifyContent: 'center', padding: '12px 14px', minHeight: 44 }}>
              {busy ? 'Checking…' : 'Confirm my email'}
            </button>
            <p style={{ margin: 0, color: 'var(--muted)', fontSize: 12.5, lineHeight: 1.6, textAlign: 'center' }}>
              Do not remember it?{' '}
              <Link to={`/forgot-password${confirmedEmail ? `?email=${encodeURIComponent(confirmedEmail)}` : ''}`} style={{ color: 'var(--accent)', fontWeight: 600 }}>
                Reset your password
              </Link>
              <br/>Did not sign up for Ivy? You can close this page. Nothing has been confirmed.
            </p>
          </form>
        )}
        {(status === 'ok' || status === 'already') && (
          <>
            <div style={{
              width: 56, height: 56, borderRadius: 99, alignSelf: 'center',
              background: 'var(--accent-soft)', color: 'var(--accent)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <Icons.Check size={28} sw={2.4} />
            </div>
            <h1 className="page-title" style={{ margin: 0, fontSize: 24 }}>
              {status === 'already' ? 'Already confirmed' : 'Email confirmed'}
            </h1>
            <p style={{ margin: 0, color: 'var(--muted)', fontSize: 13 }}>
              {status === 'already'
                ? "Looks like you've already confirmed this email. Taking you in…"
                : 'Taking you to your dashboard…'}
            </p>
          </>
        )}
        {status === 'confirmed' && (
          <>
            <div style={{
              width: 56, height: 56, borderRadius: 99, alignSelf: 'center',
              background: 'var(--accent-soft)', color: 'var(--accent)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <Icons.Check size={28} sw={2.4} />
            </div>
            <h1 className="page-title" style={{ margin: 0, fontSize: 24 }}>Email confirmed</h1>
            <p style={{ margin: 0, color: 'var(--fg-2)', fontSize: 13.5, lineHeight: 1.55 }}>
              Your Ivy account is ready. Go back to where you signed up (the Ivy app or the other tab) and it will carry on by itself. If it is still on the sign-up screen, choose Sign in there and use your email and password.
            </p>
            <Link to={`/signin${confirmedEmail ? `?email=${encodeURIComponent(confirmedEmail)}` : ''}`} className="btn btn-primary"
              style={{ justifyContent: 'center', padding: '12px 14px', minHeight: 44 }}>
              Or sign in here
            </Link>
          </>
        )}
        {status === 'error' && (
          <ErrorState errMsg={errMsg} user={user}/>
        )}
      </div>
    </AuthShell>
  );
}

// Error state for a truly-invalid/expired verification link. Surface
// a resend path for signed-in users so they don't have to navigate
// to /account to find it.
function ErrorState({ errMsg, user }) {
  const [resendState, setResendState] = useState(null); // null | 'sending' | 'sent' | { error }
  const handleResend = async () => {
    setResendState('sending');
    try {
      const r = await api.post('/auth/resend-verification');
      if (r?.alreadyVerified) setResendState({ alreadyVerified: true });
      else setResendState('sent');
    } catch (e) {
      setResendState({ error: e.message || 'Couldn\'t send the email - try again in a minute.' });
    }
  };
  return (
    <>
      <h1 className="page-title" style={{ margin: 0, fontSize: 24 }}>Couldn't confirm your email</h1>
      <p style={{ margin: 0, color: 'var(--fg-2)', fontSize: 13 }}>
        {errMsg || 'This link is invalid or has expired.'}
      </p>
      {user ? (
        // Signed-in user - let them resend without leaving the page.
        <>
          {resendState === 'sent' && (
            <div style={{
              padding: '10px 12px', borderRadius: 8,
              background: 'var(--accent-soft)', color: 'var(--accent)',
              fontSize: 13,
            }}>
              Sent. Check your inbox (and spam folder) for the new link.
            </div>
          )}
          {resendState?.alreadyVerified && (
            <div style={{ fontSize: 13, color: 'var(--accent)' }}>
              Your email is already verified - no need to resend.
            </div>
          )}
          {resendState?.error && (
            <div style={{
              padding: '10px 12px', borderRadius: 8,
              background: 'rgba(155,44,44,0.10)', border: '1px solid rgba(155,44,44,0.30)',
              color: 'var(--danger)', fontSize: 12.5,
            }}>{resendState.error}</div>
          )}
          {!resendState?.alreadyVerified && (
            <button onClick={handleResend} className="btn btn-primary"
              disabled={resendState === 'sending' || resendState === 'sent'}
              style={{ justifyContent: 'center', padding: '12px 14px' }}>
              {resendState === 'sending' ? 'Sending…'
                : resendState === 'sent' ? 'Sent ✓'
                : 'Send me a fresh link'}
            </button>
          )}
          <Link to="/" style={{ fontSize: 12.5, color: 'var(--muted)' }}>Back to home</Link>
        </>
      ) : (
        // Signed-out - push them to sign in (the account page has a
        // resend button there too).
        <>
          <p style={{ margin: 0, color: 'var(--muted)', fontSize: 12 }}>
            Sign in and we'll show a "Resend verification" button.
          </p>
          <Link to="/signin" className="btn btn-primary" style={{ justifyContent: 'center', padding: '12px 14px' }}>
            Go to sign in
          </Link>
        </>
      )}
    </>
  );
}

function Brand({ center }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, justifyContent: center ? 'center' : 'flex-start' }}>
      <div style={{
        width: 34, height: 34, borderRadius: 8,
        background: '#042b25', overflow: 'hidden',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <img src="/icon-512.png" alt="" draggable="false" style={{ width: '100%', height: '100%', display: 'block' }}/>
      </div>
      <div style={{ textAlign: 'left' }}>
        <div style={{ fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 500, letterSpacing: '-0.01em' }}>Ivy</div>
        <div className="metric-label" style={{ fontSize: 10, marginTop: 2 }}>All-in-one for solopreneurs</div>
      </div>
    </div>
  );
}
