// "Your own Ivy address" on the marketing site.
//
// Every business on Ivy gets joinivy.ai/<name>: one short link that opens
// its website, or its booking page if that is all it has
// (api/_lib/ivyAddress.js). This band lets a visitor type their business
// name and see what their address would look like. It checks nothing and
// promises nothing: names are first come, first served, chosen at set-up.
import { useState } from 'react';
import { SignupCta } from './Chrome.jsx';

export const ADDRESS_HOST = 'joinivy.ai';

// The same shape a real name has: lowercase letters, digits and hyphens.
export function addressNameFrom(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40).replace(/-+$/g, '');
}

export const ADDRESS_CSS = `
.site-root .addr-box{max-width:620px;margin:40px auto 0;background:var(--panel);border:1px solid var(--border);border-radius:18px;padding:28px;text-align:left}
.site-root .addr-label{display:block;font-size:13px;font-weight:600;color:var(--dim);margin-bottom:10px}
.site-root .addr-field{display:flex;align-items:center;background:var(--bg);border:1px solid var(--border2);border-radius:12px;padding:0 16px;transition:.2s}
.site-root .addr-field:focus-within{border-color:var(--lime);box-shadow:0 0 0 3px rgba(76,186,127,.18)}
.site-root .addr-host{font-size:18px;color:var(--dim);white-space:nowrap;font-weight:500}
.site-root .addr-field input{flex:1;min-width:0;background:transparent;border:0;outline:0;color:var(--text);font:inherit;font-size:18px;font-weight:600;padding:16px 0 16px 1px}
.site-root .addr-field input::placeholder{color:var(--dim);opacity:.7;font-weight:500}
.site-root .addr-preview{margin-top:14px;min-height:26px;font-size:15px;color:var(--muted)}
.site-root .addr-preview b{color:var(--lime);font-weight:600;overflow-wrap:anywhere}
.site-root .addr-row{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-top:18px}
.site-root .addr-note{font-size:13px;color:var(--dim);margin:0;flex:1;min-width:200px}
.site-root .addr-points{display:flex;gap:10px 22px;flex-wrap:wrap;justify-content:center;margin-top:26px;font-size:14px;color:var(--muted)}
.site-root .addr-points span::before{content:"✓";color:var(--lime);font-weight:700;margin-right:8px}
@media(max-width:560px){.site-root .addr-box{padding:20px}.site-root .addr-host,.site-root .addr-field input{font-size:16px}}
`;

export default function IvyAddressBand() {
  const [typed, setTyped] = useState('');
  const name = addressNameFrom(typed);
  return (
    <section data-ivy-address-band>
      <div className="container center">
        <span className="eyebrow">Your own Ivy address</span>
        <h2>Your name in the link.</h2>
        <p className="section-sub" style={{ margin: '0 auto' }}>
          Every business on Ivy gets its own address. Put it in your bio, on your cards, on your van.
          It opens your website, or your booking page if that is all you need.
        </p>
        <div className="addr-box">
          <label className="addr-label" htmlFor="addr-name">See yours</label>
          <div className="addr-field">
            <span className="addr-host" aria-hidden="true">{ADDRESS_HOST}/</span>
            <input id="addr-name" type="text" value={typed} onChange={(e) => setTyped(e.target.value)}
              placeholder="yourbusiness" maxLength={60} autoCapitalize="none" autoCorrect="off" spellCheck={false}
              aria-label={`Your business name, to preview your ${ADDRESS_HOST} address`} aria-describedby="addr-note"/>
          </div>
          <div className="addr-preview" aria-live="polite" data-address-preview>
            {name
              ? <>Your address would look like <b>{ADDRESS_HOST}/{name}</b></>
              : <>Type your business name to see your address.</>}
          </div>
          <div className="addr-row">
            <SignupCta className="btn btn-primary">Get my address</SignupCta>
            <p className="addr-note" id="addr-note">Names are first come, first served. You choose yours when you set up.</p>
          </div>
        </div>
        <div className="addr-points">
          <span>Nothing to buy or connect</span>
          <span>Live the moment you publish</span>
          <span>Website and booking behind one link</span>
        </div>
      </div>
    </section>
  );
}
