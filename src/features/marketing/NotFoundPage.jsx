// 404 catch-all. Reached when react-router can't match the URL to any
// declared route. Renders a tiny page rather than an empty <Routes/>
// outlet so users don't see a blank screen on bad URLs.
import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import MarketingShell, { SimpleNav, SimpleFooter } from './MarketingShell.jsx';
import { api } from '../../lib/api.js';
import { isNative } from '../../lib/platform.js';
import { isPlatformHost } from '../../lib/publicUrl.js';

// joinivy.ai/<name>: a business's own Ivy address. The live site sends
// these straight to the business's page before the app loads
// (api/address/[name].js). This is the same look-up for the cases that
// route does not cover, so the short address always works.
const NAME_RE = /^\/([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)\/?$/;

export default function NotFoundPage() {
  const loc = useLocation();
  const name = (!isNative() && isPlatformHost(window.location.host) && NAME_RE.exec(loc.pathname)?.[1]) || null;
  const [checking, setChecking] = useState(!!name);
  useEffect(() => {
    if (!name) { setChecking(false); return undefined; }
    let live = true;
    setChecking(true);
    api.get(`/address/${encodeURIComponent(name)}?json=1`)
      .then((r) => {
        if (!live) return;
        if (r?.found && typeof r.path === 'string' && /^\/(site|book)\/[a-z0-9-]+$/.test(r.path)) window.location.replace(r.path);
        else setChecking(false);
      })
      .catch(() => { if (live) setChecking(false); });
    return () => { live = false; };
  }, [name]);
  // While the name is being looked up, show nothing rather than a flash of
  // "we can't find that page" in front of a page that does exist.
  if (checking) return <MarketingShell style={{ minHeight: '100vh' }}><span data-address-lookup/></MarketingShell>;
  return (
    <MarketingShell style={{ display: 'flex', flexDirection: 'column' }}>
      <SimpleNav/>
      <main style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '64px 18px' }}>
        <div style={{ maxWidth: 480, textAlign: 'center' }}>
          <div style={{ fontFamily: 'var(--font-display)', fontSize: 86, lineHeight: 1,
            letterSpacing: '-0.04em', color: 'var(--muted)' }}>404</div>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 28, letterSpacing: '-0.02em',
            margin: '12px 0 8px' }}>
            We can't find that page
          </h1>
          <p style={{ fontSize: 14, color: 'var(--muted)', lineHeight: 1.55, marginBottom: 24 }}>
            The page you were looking for doesn't exist - maybe a typo in the URL, or a link
            that's gone stale. Try one of the links below.
          </p>
          <p style={{ fontSize: 11.5, color: 'var(--muted2, var(--muted))',
            wordBreak: 'break-all', marginBottom: 28 }}>
            <code>{loc.pathname}</code>
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <Link to="/" className="btn btn-primary">
              <Icons.Home size={13}/> Home
            </Link>
            <Link to="/dashboard" className="btn btn-outline">
              <Icons.Trending size={13}/> My dashboard
            </Link>
            <Link to="/me" className="btn btn-outline">
              <Icons.Users size={13}/> Client portal
            </Link>
          </div>
        </div>
      </main>
      <SimpleFooter/>
    </MarketingShell>
  );
}
