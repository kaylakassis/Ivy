// /app-return - where Ivy's checkout lands when it was started from the
// iPhone app.
//
// The checkout runs in the phone's browser, where the person is not signed
// in to Ivy, so this page knows nothing about them and asks for nothing. It
// says what happened and sends them back into the app, which then confirms
// the plan with the server itself (src/features/billing/Paywall.jsx).
import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { useTweaks } from '../../lib/tweaks.js';

export default function AppReturnPage() {
  const [params] = useSearchParams();
  const done = params.get('status') === 'subscribed';
  const [tweaks] = useTweaks();
  return (
    <div className={`app-root dir-${tweaks.direction}`} style={{
      minHeight: '100vh', padding: '48px 24px', background: 'var(--page)', color: 'var(--fg)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <div className="card" data-app-return={done ? 'subscribed' : 'cancelled'} style={{ maxWidth: 440, width: '100%', padding: 32, textAlign: 'center' }}>
        <div style={{
          width: 56, height: 56, borderRadius: 99, margin: '0 auto 16px',
          background: done ? 'var(--ok)' : 'var(--surface-2)', color: done ? '#fff' : 'var(--muted)',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        }}>{done ? <Icons.Check size={26} sw={2.4}/> : <Icons.Clock size={24} sw={2}/>}</div>
        <h1 className="page-title" style={{ margin: 0, fontSize: 24 }}>
          {done ? 'Checkout complete' : 'Checkout not finished'}
        </h1>
        <p style={{ color: 'var(--muted)', marginTop: 10, fontSize: 14, lineHeight: 1.55 }}>
          {done
            ? 'Thank you. Go back to the Ivy app and it will open up in a moment. Your receipt and plan details are on their way by email.'
            : 'Nothing was charged. Go back to the Ivy app to try again whenever you are ready.'}
        </p>
        {/* ivy:// is registered by the iPhone app (Info.plist). On a phone with
            Ivy installed this brings the app to the front; anywhere else it
            does nothing, and the line below covers that. */}
        <a href="ivy://dashboard" className="btn btn-primary"
          style={{ marginTop: 22, display: 'inline-flex', alignItems: 'center', gap: 8, textDecoration: 'none' }}>
          Open Ivy <Icons.Arrow size={12} sw={2}/>
        </a>
        <p style={{ color: 'var(--muted-2, var(--muted))', marginTop: 16, fontSize: 12 }}>
          Or just switch back to the Ivy app. You can close this tab.
        </p>
      </div>
    </div>
  );
}
