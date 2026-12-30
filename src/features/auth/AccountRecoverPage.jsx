// /account-recover?token=... - undo a soft-deleted account using the
// recovery token from the deletion confirmation email. Auto-submits the
// token on load (one-click recovery), with a clear retry / error state if
// the link is expired, used, or otherwise invalid.
import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams, useNavigate } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { api } from '../../lib/api.js';
import AuthShell from './AuthShell.jsx';
import { useAuth } from '../../lib/auth.jsx';

export default function AccountRecoverPage() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { beginMfa } = useAuth();
  const token = params.get('token') || '';

  const [state, setState] = useState(token ? 'working' : 'no-token');
  const [err, setErr]     = useState(null);
  const [restored, setRestored] = useState(null);
  const tried = useRef(false);

  // Auto-fire once on mount when a token is present. Guarded by a ref so
  // StrictMode's double-invoke (dev only) doesn't double-submit.
  useEffect(() => {
    if (!token || tried.current) return;
    tried.current = true;
    let cancelled = false;
    (async () => {
      try {
        const r = await api.post('/account/restore', { token });
        if (cancelled) return;
        if (r.mfaRequired) {
          // 2FA account: the account is back, the session waits for the code.
          beginMfa(r.mfaToken, r);
          nav('/signin?mfa=1', { replace: true });
          return;
        }
        if (r.alreadyRestored && !r.restored) { setState('already'); return; }
        setRestored(r.user || null);
        // An account whose email was never confirmed is restored but not
        // signed in: we emailed a link to choose a new password instead.
        setState(r.passwordReset ? 'choose-password' : 'done');
      } catch (ex) {
        if (cancelled) return;
        setErr(ex.message || 'Could not restore your account.');
        setState('error');
      }
    })();
    return () => { cancelled = true; };
  }, [token]);

  return (
    <AuthShell>
      <div className="card" style={{
        padding: 28, width: '100%', maxWidth: 440,
        display: 'flex', flexDirection: 'column', gap: 14, alignItems: 'flex-start',
      }}>
        {state === 'no-token' && (
          <>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600 }}>Recovery link required</h1>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-2)', lineHeight: 1.55 }}>
              Open the account-deletion email we sent you and click the <strong>Keep my account</strong> button to restore your Ivy account.
            </p>
            <Link to="/" className="btn btn-outline" style={{ marginTop: 8 }}>
              Back to home
            </Link>
          </>
        )}

        {state === 'working' && (
          <>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600 }}>
              Restoring your account…
            </h1>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-2)', lineHeight: 1.55 }}>
              Hang tight, this only takes a second.
            </p>
          </>
        )}

        {state === 'done' && (
          <>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 10 }}>
              <Icons.Check size={20} sw={2}/> Welcome back
            </h1>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-2)', lineHeight: 1.55 }}>
              Your Ivy account{restored?.email ? ` (${restored.email})` : ''} is restored. Your clients, bookings, invoices, and history are exactly where you left them.
            </p>
            <button type="button" className="btn btn-primary" onClick={() => nav('/', { replace: true })}>
              Go to my dashboard
            </button>
          </>
        )}

        {state === 'choose-password' && (
          <>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 10 }}>
              <Icons.Check size={20} sw={2}/> Your account is restored
            </h1>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-2)', lineHeight: 1.55 }}>
              One more step. We emailed{restored?.email ? <> <strong>{restored.email}</strong></> : ' you'} a link to choose a new password. Open it and you will be signed in.
            </p>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)', lineHeight: 1.55 }}>
              The link works for 60 minutes. If it does not arrive, use <Link to="/forgot-password" style={{ color: 'var(--accent)' }}>Forgot password</Link> to get another.
            </p>
            <Link to="/signin" className="btn btn-outline">Go to sign in</Link>
          </>
        )}

        {state === 'already' && (
          <>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600 }}>This account is already restored</h1>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-2)', lineHeight: 1.55 }}>
              Your account is active. Sign in with your email and password to pick up where you left off.
            </p>
            <Link to="/signin" className="btn btn-primary">Sign in</Link>
          </>
        )}

        {state === 'error' && (
          <>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600 }}>We couldn't restore this account</h1>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-2)', lineHeight: 1.55 }}>
              {err || 'This recovery link is invalid, already used, or expired.'}
            </p>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)', lineHeight: 1.55 }}>
              Recovery links work for 30 days after deletion. If yours has expired, the account is no longer recoverable. If you think this is wrong, reach us at <a href="mailto:hello@joinivy.ai" style={{ color: 'var(--accent)' }}>hello@joinivy.ai</a>.
            </p>
            <Link to="/" className="btn btn-outline">Back to home</Link>
          </>
        )}
      </div>
    </AuthShell>
  );
}
