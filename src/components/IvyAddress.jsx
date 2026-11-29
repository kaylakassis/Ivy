// A business's own Ivy address: joinivy.ai/<name>.
//
// The short link a business shares. It opens their website when they have
// published one, and their booking page otherwise (api/_lib/ivyAddress.js).
// The app only shows it when the server says the name really leads to this
// business (`ivyAddress` on /api/me).
import React, { useState } from 'react';
import { Icons } from './Icons.jsx';
import { useUserContext } from '../lib/userContext.jsx';

export const IVY_ADDRESS_HOST = 'joinivy.ai';

// The address as people will read it, with the business's own part standing out.
export function IvyAddressPill({ name, placeholder = 'yourbusiness', style }) {
  const own = name || placeholder;
  return (
    <span data-ivy-address-pill style={{
      display: 'inline-flex', alignItems: 'center', gap: 8, maxWidth: '100%',
      padding: '9px 14px', borderRadius: 999,
      background: 'var(--surface)', border: '1px solid var(--border-strong, var(--border))',
      fontSize: 14, lineHeight: 1.2, color: 'var(--muted)', ...style,
    }}>
      <Icons.Globe size={14} stroke="var(--accent)" sw={1.8}/>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        {IVY_ADDRESS_HOST}/<strong style={{ color: 'var(--fg)', fontWeight: 650, opacity: name ? 1 : 0.75 }}>{own}</strong>
      </span>
    </span>
  );
}

export default function IvyAddressCard({ style }) {
  const { ctx } = useUserContext();
  const [copied, setCopied] = useState(false);
  const address = ctx?.ivyAddress;
  if (!address?.name) return null;
  const copy = () => {
    navigator.clipboard?.writeText(address.url).then(() => {
      setCopied(true); setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };
  return (
    <div data-ivy-address-card style={{
      padding: 14, borderRadius: 10, background: 'var(--accent-tint, var(--surface-2))',
      border: '1px solid var(--accent)', ...style,
    }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Your Ivy address</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <IvyAddressPill name={address.name}/>
        <button type="button" className="btn btn-primary" onClick={copy} style={{ padding: '8px 14px', fontSize: 13 }}>
          {copied ? <><Icons.Check size={13} sw={2.2}/> Copied</> : <><Icons.Copy size={13}/> Copy</>}
        </button>
      </div>
      <div style={{ marginTop: 8, fontSize: 12, color: 'var(--fg-2)', lineHeight: 1.5 }}>
        {address.kind === 'site'
          ? 'The short link to share. It opens your website, where clients can book.'
          : 'The short link to share. It opens your booking page. Publish a website and it will open that instead.'}
      </div>
    </div>
  );
}
