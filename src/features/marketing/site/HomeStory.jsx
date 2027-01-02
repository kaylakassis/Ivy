// The pinned scroll story in the home page's "One login. The whole
// business." section: four moments of one client's journey (book, pay,
// message, follow-up), each with a small mock of the product.
//
// How it holds still: plain CSS. `.story` is a tall block (its content plus
// 200vh of spare height) and the part inside it that should hold still is
// position: sticky, so the browser keeps it on screen while the visitor
// scrolls through the block at their own speed. Nothing takes over the
// scroll wheel. A passive scroll listener only works out which step the
// visitor has reached and sets it as the active one.
//
// On a tall, wide screen the section's heading holds still with the steps
// (TALL_MQ: the whole of `.story-sticky` sticks). On a shorter one there
// is no room for both, so the heading scrolls away and only the steps and
// panel stick (`.story-pin`).
//
// Where it does not pin: narrow or short screens, reduced motion, and
// browsers with JavaScript off all get the same four steps as a plain
// stacked list (copy, then its panel), every panel showing. That is the
// default CSS; the pinned layout lives inside the PIN_MQ media query.
// The panels are drawings of the product built from HTML and CSS in the
// style of the hero chat; there are no product screenshots in public/.
import { useEffect, useRef, useState } from 'react';

// Wide and tall enough for two columns to fit under the nav, motion
// allowed, scripting on. Browsers that do not know `scripting` skip the
// block and show the stacked list, which is the safe side.
export const PIN_MQ = '(min-width: 861px) and (min-height: 640px) and (prefers-reduced-motion: no-preference) and (scripting: enabled)';
// Room for the section heading to hold still as well.
const TALL_MQ = `${PIN_MQ} and (min-height: 800px) and (min-width: 1000px)`;
const NAV_H = 64; // the fixed site nav; the pinned part sticks just under it

const sq = (i) => ({ className: 'sq', style: { '--i': i } });

const STEPS = [
  {
    key: 'book',
    title: 'A client books',
    text: 'They pick a time on your booking page, pay the deposit and sign the intake form in one go. Reminders send themselves.',
    alt: 'A booking page: Deep Tissue, 60 minutes, Friday at 2:00 PM picked, deposit on a card, and a confirmation that the booking is made and reminders are scheduled.',
    panel: (
      <div className="mock">
        <div className="mock-head"><span className="mock-url">joinivy.ai/yourbusiness</span><span className="mock-tag">Booking page</span></div>
        <div className="mock-body">
          <div {...sq(0)}><div className="mock-row"><div><b>Deep Tissue, 60 min</b><small>intake form + waiver included</small></div><span className="mock-amt">$120</span></div></div>
          <div {...sq(1)}><div className="mock-chips">{['Thu', 'Fri', 'Sat', 'Mon'].map((d) => <span key={d} className={`mock-chip${d === 'Fri' ? ' on' : ''}`}>{d}</span>)}</div></div>
          <div {...sq(2)}><div className="mock-chips">{['10:00 AM', '12:30 PM', '2:00 PM', '4:00 PM'].map((t) => <span key={t} className={`mock-chip${t === '2:00 PM' ? ' on' : ''}`}>{t}</span>)}</div></div>
          <div {...sq(3)}><div className="mock-row"><small>Deposit $30 · card on file</small><span className="mock-btn">Confirm booking</span></div></div>
          <div {...sq(4)}><div className="mock-note">✓ Booked for Friday at 2:00 PM · reminders scheduled</div></div>
        </div>
      </div>
    ),
  },
  {
    key: 'pay',
    title: 'You get paid',
    text: 'Ivy drafts the invoice when the session completes. You tap send, they pay from a link, and the money lands in your own Stripe account.',
    alt: 'An invoice to Sarah M. for 3 sessions at $120, $360 in total: drafted by Ivy when the session completed, sent with a pay link, and paid.',
    panel: (
      <div className="mock">
        <div className="mock-head"><span>Invoice #1043</span><span className="mock-tag">Paid</span></div>
        <div className="mock-body">
          <div {...sq(0)}><div className="mock-row"><div><b>Sarah M.</b><small>3 sessions × $120</small></div><span className="mock-amt big">$360</span></div></div>
          <ul className="mock-tl">
            <li {...sq(1)}>Drafted by Ivy when the session completed</li>
            <li {...sq(2)}>Sent with your pay link</li>
            <li {...sq(3)}>Paid, straight to your Stripe account</li>
          </ul>
          <div {...sq(4)}><div className="mock-note">✓ Nothing to chase. Overdue reminders are automatic.</div></div>
        </div>
      </div>
    ),
  },
  {
    key: 'talk',
    title: 'You stay in touch',
    text: "Messages, photos and voice memos in one thread. Replies land in your client's free portal, next to their bookings and invoices.",
    alt: 'A message thread with Maya R.: she asks for the same time next week, you reply with your booking link, and she answers with a voice memo that is transcribed.',
    panel: (
      <div className="mock">
        <div className="mock-head"><span className="mock-av">M</span><span>Maya R.</span><span className="mock-tag">Client portal</span></div>
        <div className="mock-body">
          <div {...sq(0)}><div className="mock-bub them">Thank you for today! Can I get the same time next week?</div></div>
          <div {...sq(1)}><div className="mock-bub me">Of course. Here's my booking link.<span className="mock-link">joinivy.ai/yourbusiness</span></div></div>
          <div {...sq(2)}>
            <div className="mock-bub them">
              <span className="mock-wave">{[6, 12, 16, 9, 14, 5, 11, 15, 8, 13, 6, 10, 4].map((h, i) => <i key={i} style={{ height: h }}/>)}</span>
              <small>Voice memo, transcribed: "Booked for Friday. See you then."</small>
            </div>
          </div>
        </div>
      </div>
    ),
  },
  {
    key: 'follow',
    title: 'Ivy follows up',
    text: 'Ivy notices who has gone quiet and drafts the check-in. Nothing reaches a client until you approve it.',
    alt: 'Ivy says Sarah is 22 days quiet and shows a drafted check-in message with the booking link, waiting for approval before it sends.',
    panel: (
      <div className="mock">
        <div className="mock-head"><span className="mock-av"><img src="/icon-512.png" alt=""/></span><span>Ivy</span><span className="mock-status">online</span></div>
        <div className="mock-body">
          <div {...sq(0)}><div className="mock-bub them"><b>Sarah</b> is 22 days quiet. I drafted a check-in with your booking link.</div></div>
          <div {...sq(1)}><div className="mock-draft"><small>Draft to Sarah</small>Hi Sarah, it's been a few weeks. Want your usual Friday spot back? Here's my link to book.</div></div>
          <div {...sq(2)}><div className="mock-row start"><span className="mock-btn">Approve and send</span><span className="mock-btn ghost">Edit</span></div></div>
          <div {...sq(3)}><div className="mock-note">Nothing sends until you approve it.</div></div>
        </div>
      </div>
    ),
  },
];
const N = STEPS.length;

export const STORY_CSS = `
/* SCROLL STORY: stacked list by default */
.site-root .story-pin{margin-top:52px;text-align:left}
.site-root .story-steps{list-style:none;display:grid;gap:64px}
.site-root .story-step{display:grid;grid-template-columns:.8fr 1.2fr;gap:56px;align-items:center}
.site-root .story-step:nth-child(even) .story-copy{order:2}
.site-root .story-h{display:flex;align-items:baseline;gap:12px;margin-bottom:8px}
.site-root .story-h .n{font-family:var(--head);font-size:13px;color:var(--lime);letter-spacing:.08em}
.site-root .story-h h3{font-size:21px;font-weight:600;line-height:1.3}
.site-root .story-copy p{font-size:15px;color:var(--muted);max-width:430px}
.site-root .story-rail{display:none}
/* MOCK PRODUCT PANELS */
.site-root .mock{background:var(--panel);border:1px solid var(--border2);border-radius:16px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.5);font-size:13.5px;line-height:1.5}
.site-root .mock-head{display:flex;align-items:center;gap:10px;min-height:54px;padding:12px 18px;border-bottom:1px solid var(--border);background:var(--panel2);font-family:var(--head);font-weight:600;font-size:14px}
.site-root .mock-head>:last-child{margin-left:auto}
.site-root .mock-url{font-family:Inter,sans-serif;font-weight:500;font-size:12.5px;color:var(--muted);background:var(--bg);border:1px solid var(--border);border-radius:999px;padding:4px 12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.site-root .mock-av{flex:0 0 auto;width:28px;height:28px;border-radius:8px;overflow:hidden;background:var(--tint);border:1px solid rgba(76,186,127,.35);color:var(--lime);display:flex;align-items:center;justify-content:center;font-size:13px}
.site-root .mock-av img{width:100%;height:100%;display:block}
.site-root .mock-status{font-family:Inter,sans-serif;font-size:12px;font-weight:400;color:var(--lime);display:flex;align-items:center;gap:6px}
.site-root .mock-status::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--lime)}
.site-root .mock-tag{flex:0 0 auto;font-family:Inter,sans-serif;font-size:12px;font-weight:600;padding:4px 11px;border-radius:999px;background:var(--tint);color:var(--lime);border:1px solid rgba(76,186,127,.3);white-space:nowrap}
.site-root .mock-body{padding:18px;display:flex;flex-direction:column;gap:12px}
.site-root .mock-body>div{display:flex;flex-direction:column}
.site-root .mock small{display:block;font-size:12.5px;color:var(--dim);font-weight:400}
.site-root .mock b{font-weight:600;color:var(--text)}
.site-root .mock-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.site-root .mock-row.start{justify-content:flex-start}
.site-root .mock-amt{font-family:var(--head);font-weight:600;font-size:16px}
.site-root .mock-amt.big{font-size:24px;color:var(--lime)}
.site-root .mock-chips{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.site-root .mock-chip{text-align:center;padding:9px 2px;border-radius:9px;background:var(--bg);border:1px solid var(--border);font-size:12.5px;font-weight:600;color:var(--muted);white-space:nowrap}
.site-root .mock-chip.on{background:var(--lime);border-color:var(--lime);color:var(--ink)}
.site-root .mock-btn{display:inline-block;padding:9px 14px;border-radius:8px;background:var(--lime);border:1px solid var(--lime);color:var(--ink);font-weight:600;font-size:13px;white-space:nowrap}
.site-root .mock-btn.ghost{background:transparent;border-color:var(--border2);color:var(--text)}
.site-root .mock-note{padding:9px 12px;background:rgba(76,186,127,.08);border:1px solid rgba(76,186,127,.25);border-radius:8px;font-size:12.5px;color:var(--lime)}
.site-root .mock-tl{list-style:none;display:grid;gap:10px;color:var(--muted)}
.site-root .mock-tl li{display:flex;gap:9px}
.site-root .mock-tl li::before{content:'✓';color:var(--lime);font-weight:700}
.site-root .mock-bub{max-width:86%;padding:10px 14px;border-radius:12px}
.site-root .mock-bub.them{align-self:flex-start;background:var(--panel2);border:1px solid var(--border);border-bottom-left-radius:4px;color:var(--muted)}
.site-root .mock-bub.me{align-self:flex-end;background:var(--tint);border:1px solid rgba(76,186,127,.3);border-bottom-right-radius:4px}
.site-root .mock-link{display:table;margin-top:7px;padding:3px 10px;border-radius:999px;background:var(--bg);border:1px solid var(--border2);font-size:12px;color:var(--lime)}
.site-root .mock-wave{display:flex;align-items:center;gap:3px;height:18px;margin-bottom:5px}
.site-root .mock-wave i{width:3px;border-radius:2px;background:var(--lime)}
.site-root .mock-draft{padding:12px 14px;border-radius:10px;background:var(--bg);border:1px dashed var(--border2)}
.site-root .mock-draft small{margin-bottom:4px}
@media(max-width:860px){
 .site-root .story-pin{margin-top:40px}
 .site-root .story-steps{gap:44px}
 .site-root .story-step{grid-template-columns:1fr;gap:18px}
 .site-root .story-step:nth-child(even) .story-copy{order:0}
 .site-root .story-panel{width:100%;max-width:520px}
}
/* PINNED: the block is tall, the steps and panel stick under the nav */
@media ${PIN_MQ}{
 .site-root .story::after{content:'';display:block;height:200vh}
 .site-root .story-sticky{display:contents}
 .site-root .story-head{padding-bottom:8px}
 .site-root .story-pin{position:sticky;top:${NAV_H}px;height:calc(100vh - ${NAV_H}px);margin-top:0;display:flex;align-items:center}
 .site-root .story-pin>.container{width:100%}
 .site-root .story-steps{position:relative;display:block;min-height:430px;padding-left:30px}
 .site-root .story-step{display:block;width:41%}
 .site-root .story-copy{padding:13px 0;opacity:.82;cursor:pointer;transition:opacity .35s ease}
 .site-root .story-copy:hover{opacity:.92}
 .site-root .story-step.on .story-copy{opacity:1;cursor:default}
 /* The step in view is marked by its heading's colour and the rail, not by
    fading the others until they are hard to read (contrast must hold). */
 .site-root .story-h h3{transition:color .35s ease}
 .site-root .story-step:not(.on) .story-h h3{color:var(--muted)}
 .site-root .story-panel{position:absolute;left:47%;right:0;top:50%;opacity:0;transform:translateY(calc(-50% + 18px)) scale(.98);transition:opacity .45s ease,transform .45s ease;pointer-events:none}
 .site-root .story-step.on .story-panel{opacity:1;transform:translateY(-50%)}
 .site-root .story-rail{display:block;position:absolute;left:0;top:13px;bottom:13px;width:2px;border-radius:2px;background:var(--border2);overflow:hidden}
 .site-root .story-rail i{position:absolute;inset:0;background:var(--lime);transform-origin:50% 0;transform:scaleY(.03)}
 .site-root .story .sq{opacity:0;transform:translateY(8px);transition:opacity .4s ease,transform .4s ease}
 .site-root .story-step.on .sq{opacity:1;transform:none;transition-delay:calc(var(--i,0) * 240ms + 250ms)}
}
/* PINNED, with room: the heading holds still too */
@media ${TALL_MQ}{
 .site-root .story-sticky{display:flex;flex-direction:column;justify-content:center;gap:40px;position:sticky;top:${NAV_H}px;height:calc(100vh - ${NAV_H}px)}
 .site-root .story-head{padding-bottom:0}
 .site-root .story-pin{position:static;height:auto;display:block}
}
`;

// The part of the story that is stuck right now, and how far down the
// block it starts: the whole thing on a tall screen, otherwise the steps
// and panel, which start below the heading.
function stuckPart(tall, sticky, head, pin) {
  return tall ? { el: sticky, lead: 0 } : { el: pin, lead: head.offsetHeight };
}

// `children` is the section's heading (eyebrow, h2, sub), kept in the page.
export default function HomeStory({ children }) {
  const wrapRef = useRef(null);
  const stickyRef = useRef(null);
  const headRef = useRef(null);
  const pinRef = useRef(null);
  const railRef = useRef(null);
  const [active, setActive] = useState(0);

  // How far through the tall block the visitor is, as a step number.
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(PIN_MQ);
    const tall = window.matchMedia(TALL_MQ);
    let raf = 0;
    const measure = () => {
      raf = 0;
      const wrap = wrapRef.current;
      if (!wrap || !mq.matches) return;
      const { el, lead } = stuckPart(tall.matches, stickyRef.current, headRef.current, pinRef.current);
      const span = wrap.offsetHeight - lead - el.offsetHeight;
      if (span <= 0) return;
      const p = Math.min(1, Math.max(0, (NAV_H - lead - wrap.getBoundingClientRect().top) / span));
      setActive(Math.min(N - 1, Math.floor(p * N)));
      if (railRef.current) railRef.current.style.transform = `scaleY(${Math.max(0.03, p).toFixed(4)})`;
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(measure); };
    measure();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  // Clicking a step's text scrolls to it (pinned layout only). Everything
  // it leads to is also reached by scrolling.
  const goTo = (i) => {
    const wrap = wrapRef.current;
    if (!wrap || !window.matchMedia(PIN_MQ).matches) return;
    const { el, lead } = stuckPart(window.matchMedia(TALL_MQ).matches, stickyRef.current, headRef.current, pinRef.current);
    const span = wrap.offsetHeight - lead - el.offsetHeight;
    const top = window.scrollY + wrap.getBoundingClientRect().top + lead - NAV_H + (span * (i + 0.5)) / N;
    window.scrollTo({ top, behavior: 'smooth' });
  };

  return (
    <div className="story" ref={wrapRef}>
      <div className="story-sticky" ref={stickyRef}>
        <div className="container center story-head" ref={headRef}>{children}</div>
        <div className="story-pin" ref={pinRef}>
          <div className="container">
            <ol className="story-steps">
              {STEPS.map((s, i) => (
                <li key={s.key} className={`story-step${i === active ? ' on' : ''}`}>
                  <div className="story-copy" onClick={() => goTo(i)}>
                    <div className="story-h"><span className="n" aria-hidden="true">{`0${i + 1}`}</span><h3>{s.title}</h3></div>
                    <p>{s.text}</p>
                  </div>
                  <div className="story-panel" role="img" aria-label={s.alt}>{s.panel}</div>
                </li>
              ))}
              <li className="story-rail" aria-hidden="true"><i ref={railRef}/></li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
