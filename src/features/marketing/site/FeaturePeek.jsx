// Feature cards that show a small preview: the `.feat` cards on the home
// page and the `.mini` cards on /features.
//
// The preview is a little HTML/CSS drawing of the feature (no image to
// download). It shows when the card is hovered, when its "Preview" button
// has keyboard focus, and when that button is tapped or clicked, so it is
// never reachable by hover alone. The button is always visible on touch
// screens; with a mouse it only shows while focused, because hovering the
// card already does the job. The drawing floats over the card's top right
// corner (position: absolute), so opening it moves nothing on the page.
import { useId, useRef, useState } from 'react';

export const PEEK_CSS = `
/* FEATURE PREVIEWS */
.site-root .has-peek{position:relative}
.site-root .peek-btn{position:absolute;top:12px;right:12px;z-index:2;font-family:inherit;font-size:12px;font-weight:600;line-height:1;color:var(--muted);background:var(--bg);border:1px solid var(--border2);border-radius:999px;padding:9px 13px;cursor:pointer;transition:opacity .2s,color .2s,border-color .2s}
.site-root .peek-btn:hover,.site-root .peek-btn[aria-expanded="true"]{color:var(--lime);border-color:rgba(76,186,127,.5)}
.site-root .peek-btn:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
.site-root .peek{position:absolute;right:12px;top:-40px;z-index:3;width:188px;height:106px;padding:10px;border-radius:12px;background:var(--bg);border:1px solid var(--border2);box-shadow:0 18px 40px rgba(0,0,0,.55);overflow:hidden;pointer-events:none;opacity:0;transform:translateY(8px) scale(.96);transform-origin:100% 100%;transition:opacity .2s ease,transform .2s ease}
.site-root .peek-btn[aria-expanded="true"]+.peek{opacity:1;transform:none}
@media (hover:hover){
 .site-root .peek-btn{opacity:0}
 .site-root .peek-btn:focus-visible{opacity:1}
 .site-root .has-peek:hover .peek{opacity:1;transform:none}
}
@media (prefers-reduced-motion: reduce){.site-root .peek{transition:none;transform:none}}
.site-root .pk{display:flex;flex-direction:column;gap:6px;height:100%;font-size:9px;line-height:1.25;color:var(--muted);text-align:left}
.site-root .pk b{color:var(--text);font-weight:600}
.site-root .pk-r{display:flex;align-items:center;gap:5px;min-width:0}
.site-root .pk-end{margin-left:auto}
.site-root .pk-foot{margin-top:auto}
.site-root .pk-b{display:block;height:5px;border-radius:3px;background:var(--border2)}
.site-root .pk-t{font-size:8px;font-weight:700;padding:2px 6px;border-radius:999px;background:var(--tint);color:var(--lime);border:1px solid rgba(76,186,127,.3);white-space:nowrap}
.site-root .pk-t.grey{background:var(--panel);color:var(--muted);border-color:var(--border2)}
.site-root .pk-c{flex:1;text-align:center;padding:4px 0;border-radius:5px;background:var(--panel);border:1px solid var(--border);font-weight:600}
.site-root .pk-c.on{background:var(--lime);border-color:var(--lime);color:var(--ink)}
.site-root .pk-av{flex:0 0 auto;width:13px;height:13px;border-radius:50%;background:var(--tint);border:1px solid rgba(76,186,127,.4)}
.site-root .pk-hr{height:1px;background:var(--border)}
.site-root .pk-bub{max-width:82%;padding:4px 7px;border-radius:8px 8px 8px 2px;background:var(--panel2);border:1px solid var(--border)}
.site-root .pk-bub.me{align-self:flex-end;border-radius:8px 8px 2px 8px;background:var(--tint);border-color:rgba(76,186,127,.3);color:var(--text)}
.site-root .pk-wave{display:flex;align-items:center;gap:2px;height:12px}
.site-root .pk-wave i{width:2px;border-radius:1px;background:var(--lime)}
.site-root .pk-url{flex:1;padding:3px 7px;border-radius:999px;background:var(--panel);border:1px solid var(--border);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.site-root .pk-hero{flex:1;border-radius:6px;background:linear-gradient(135deg,var(--tint),var(--panel2));border:1px solid var(--border)}
.site-root .pk-node{padding:4px 8px;border-radius:6px;background:var(--panel);border:1px solid var(--border);color:var(--text);align-self:flex-start;position:relative}
.site-root div.pk-node::before{content:'';position:absolute;left:12px;top:-8px;height:7px;width:1px;background:var(--lime)}
.site-root .pk-dots{display:flex;gap:4px}
.site-root .pk-dots i{width:9px;height:9px;border-radius:50%;border:1px solid var(--border2)}
.site-root .pk-dots i.on{background:var(--lime);border-color:var(--lime)}
.site-root .pk-meter{flex:1;height:6px;border-radius:3px;background:var(--panel2);overflow:hidden}
.site-root .pk-meter i{display:block;height:100%;border-radius:3px;background:var(--lime)}
.site-root .pk-bars{display:flex;align-items:flex-end;gap:5px;flex:1;min-height:0}
.site-root .pk-bars i{flex:1;border-radius:3px 3px 0 0;background:var(--border2)}
.site-root .pk-bars i.on{background:var(--lime)}
`;

const Bar = ({ w }) => <span className="pk-b" style={{ width: w }}/>;

// kind -> alt: what a screen reader is told the drawing shows; art: the drawing
const PEEKS = {
  booking: { alt: 'A booking page with Friday at 2:00 picked and a booked confirmation', art: (
    <div className="pk">
      <div className="pk-r">{['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].map((d) => <span key={d} className={`pk-c${d === 'Fri' ? ' on' : ''}`}>{d}</span>)}</div>
      <div className="pk-r">{['10:00', '2:00', '4:00'].map((t) => <span key={t} className={`pk-c${t === '2:00' ? ' on' : ''}`}>{t}</span>)}</div>
      <div className="pk-r pk-foot"><span>Reminders on</span><span className="pk-t pk-end">✓ Booked</span></div>
    </div>
  ) },
  invoice: { alt: 'An invoice for $360 marked paid', art: (
    <div className="pk">
      <div className="pk-r"><b>Invoice #1043</b><span className="pk-t pk-end">Paid</span></div>
      <div className="pk-r"><Bar w="46%"/><span className="pk-end">$240</span></div>
      <div className="pk-r"><Bar w="30%"/><span className="pk-end">$120</span></div>
      <div className="pk-hr"/>
      <div className="pk-r pk-foot"><span>Total</span><b className="pk-end">$360</b></div>
    </div>
  ) },
  clients: { alt: 'A client list with active clients and a new lead', art: (
    <div className="pk">
      <div className="pk-r"><span className="pk-av"/><b>Maya R.</b><span className="pk-t pk-end">Active</span></div>
      <div className="pk-hr"/>
      <div className="pk-r"><span className="pk-av"/><b>Jordan T.</b><span className="pk-t pk-end">Active</span></div>
      <div className="pk-hr"/>
      <div className="pk-r"><span className="pk-av"/><b>New lead</b><span className="pk-t grey pk-end">Lead</span></div>
    </div>
  ) },
  esign: { alt: 'A waiver with a signature on it, marked signed', art: (
    <div className="pk">
      <div className="pk-r"><b>Intake + waiver</b><span className="pk-t pk-end">Signed</span></div>
      <Bar w="92%"/><Bar w="78%"/><Bar w="60%"/>
      <svg className="pk-foot" width="96" height="22" viewBox="0 0 96 22" fill="none" aria-hidden="true">
        <path d="M3 15c6-9 9-12 11-7s-5 11-1 9 8-13 12-9-2 8 2 7 7-6 10-5 1 5 5 4 9-4 14-5" stroke="#4CBA7F" strokeWidth="1.6" strokeLinecap="round"/>
        <path d="M2 20.5h92" stroke="#2A5446" strokeWidth="1"/>
      </svg>
    </div>
  ) },
  messages: { alt: 'A message thread with a client, with a voice memo', art: (
    <div className="pk">
      <div className="pk-bub">Same time next week?</div>
      <div className="pk-bub me">You're in. See you Friday.</div>
      <div className="pk-r pk-foot">
        <span className="pk-wave">{[5, 9, 12, 7, 10, 4, 8, 11, 6, 9, 5].map((h, i) => <i key={i} style={{ height: h }}/>)}</span>
        <span>Voice memo, transcribed</span>
      </div>
    </div>
  ) },
  website: { alt: 'A small website published at joinivy.ai/yourbusiness', art: (
    <div className="pk">
      <div className="pk-r"><span className="pk-url">joinivy.ai/yourbusiness</span><span className="pk-t">Live</span></div>
      <div className="pk-hero"/>
      <div className="pk-r"><Bar w="34%"/><Bar w="22%"/><span className="pk-t grey pk-end">Book now</span></div>
    </div>
  ) },
  workflows: { alt: 'A workflow: when a booking completes, wait 2 days, then ask for a review', art: (
    <div className="pk" style={{ gap: 7 }}>
      <div className="pk-r"><span className="pk-node">⚡ Booking completes</span><span className="pk-t pk-end">On</span></div>
      <div className="pk-node">Wait 2 days</div>
      <div className="pk-node">Ask for a review</div>
    </div>
  ) },
  memberships: { alt: 'A ten session package with seven sessions used, and an active membership', art: (
    <div className="pk">
      <div className="pk-r"><b>10 session package</b><span className="pk-end">7 of 10</span></div>
      <div className="pk-dots">{Array.from({ length: 10 }, (_, i) => <i key={i} className={i < 7 ? 'on' : undefined}/>)}</div>
      <div className="pk-hr"/>
      <div className="pk-r"><span>Membership</span><span className="pk-t pk-end">Active</span></div>
      <div className="pk-r pk-foot"><span>Gift card</span><span className="pk-t grey pk-end">Redeemed</span></div>
    </div>
  ) },
  goals: { alt: 'A revenue goal at 72 percent with a small chart of recent months', art: (
    <div className="pk">
      <div className="pk-r"><b>Revenue goal</b><span className="pk-end">72%</span></div>
      <div className="pk-r"><span className="pk-meter"><i style={{ width: '72%' }}/></span></div>
      <div className="pk-bars">{[38, 52, 46, 64, 58, 80].map((h, i) => <i key={i} className={i === 5 ? 'on' : undefined} style={{ height: `${h}%` }}/>)}</div>
    </div>
  ) },
  folders: { alt: "A client's folder holding bookings, invoices and documents", art: (
    <div className="pk">
      <div className="pk-r"><b>📁 Maya R.</b></div>
      <div className="pk-hr"/>
      <div className="pk-r"><span>Bookings</span><Bar w="34%"/><span className="pk-end">12</span></div>
      <div className="pk-r"><span>Invoices</span><Bar w="26%"/><span className="pk-end">9</span></div>
      <div className="pk-r"><span>Documents</span><Bar w="14%"/><span className="pk-end">3</span></div>
    </div>
  ) },
  analytics: { alt: 'A bar chart of revenue with 30, 90 and 365 day views', art: (
    <div className="pk">
      <div className="pk-r"><span className="pk-c on">30 days</span><span className="pk-c">90</span><span className="pk-c">365</span></div>
      <div className="pk-bars">{[30, 44, 40, 58, 52, 70, 64, 86].map((h, i) => <i key={i} className={i === 7 ? 'on' : undefined} style={{ height: `${h}%` }}/>)}</div>
    </div>
  ) },
};

// A card with a preview. `className` is the card's own class (`feat`,
// `mini`), `kind` picks the drawing, `title` names the feature for the
// button's label. The children are the card's normal content.
export function PeekCard({ className, kind, title, children }) {
  const [open, setOpen] = useState(false);
  // Focus from a tap or click must not open the preview by itself, or the
  // click that follows would close it again.
  const byPointer = useRef(false);
  const id = useId();
  const { alt, art } = PEEKS[kind];
  return (
    <div className={`${className} has-peek`}>
      <button
        type="button"
        className="peek-btn"
        aria-expanded={open}
        aria-controls={id}
        aria-label={`Preview: ${title}`}
        onPointerDown={() => { byPointer.current = true; }}
        onFocus={() => { if (!byPointer.current) setOpen(true); }}
        onBlur={() => { byPointer.current = false; setOpen(false); }}
        onClick={() => { byPointer.current = false; setOpen((o) => !o); }}
        onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
      >Preview</button>
      <div className="peek" id={id} role="img" aria-label={alt}>{art}</div>
      {children}
    </div>
  );
}
