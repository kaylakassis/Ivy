// "Sign out everywhere", shown under 2-step verification on every account
// type (owner Account → Security, the client portal profile, the helper
// account page). A plain sign-out only clears this device; this ends every
// session the account has, on every phone and browser, this one included
// (POST /auth/logout { everywhere: true }), then lands on the sign-in page.
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../lib/auth.jsx';

export default function SignOutEverywhere() {
  const { signOut } = useAuth();
  const nav = useNavigate();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const run = async () => {
    setBusy(true); setErr('');
    try {
      await signOut({ everywhere: true });
      nav('/signin', { replace: true });
    } catch (e) {
      // Nothing was signed out: say so, and leave them signed in here.
      setErr(e?.message || 'Could not sign out everywhere. Please try again.');
      setBusy(false);
    }
  };

  return (
    <div style={{ marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 220px', minWidth: 0 }}>
          <div style={{ fontWeight: 600 }}>Sign out everywhere</div>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 3, lineHeight: 1.5 }}>
            Signs this account out on every phone and browser, including this one. Use it if you left Ivy open somewhere, or think someone else got in.
          </div>
        </div>
        {asking ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary" onClick={run} disabled={busy} style={{ whiteSpace: 'nowrap' }}>
              {busy ? 'Signing out…' : 'Yes, sign out everywhere'}
            </button>
            <button type="button" className="btn btn-outline" onClick={() => { setAsking(false); setErr(''); }} disabled={busy}>Cancel</button>
          </div>
        ) : (
          <button type="button" className="btn btn-outline" onClick={() => setAsking(true)} style={{ whiteSpace: 'nowrap' }}>
            Sign out everywhere
          </button>
        )}
      </div>
      {err && <div role="alert" style={{ fontSize: 13, color: 'var(--danger, #e5484d)', marginTop: 8 }}>{err}</div>}
    </div>
  );
}
