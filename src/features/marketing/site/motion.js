// Shared motion for the marketing site: the fade-up reveal every page uses,
// and the soft cross-fade between pages. One implementation, used by the
// home page, Features, Pricing, About, the /for pages, Integrations,
// Security and Mobile.
//
// Three rules everything here (and the page effects built on it) follows:
//
// 1. Content is never hidden by CSS alone. A "hidden until revealed" state
//    is a class this code adds after mount, so a page whose JavaScript never
//    runs shows everything.
// 2. The pages are saved as static HTML at build time by taking a snapshot
//    of the live page (scripts/prerender.mjs), so classes added here end up
//    in that file. The static copy carries <html data-prerendered> until
//    React takes over (src/main.jsx); every hidden state is written behind
//    LIVE so it only applies once React owns the page. Nothing is hidden in
//    the static copy and nothing flashes on first load.
// 3. prefers-reduced-motion: reduce switches all of it off.
import { useEffect, useLayoutEffect, useRef } from 'react';

// Prefix for "hidden until revealed" rules: true only once React has
// replaced the static copy.
export const LIVE = 'html:not([data-prerendered])';

export function reducedMotion() {
  return typeof window === 'undefined'
    || typeof window.matchMedia !== 'function'
    || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// The reveal classes are `rv` / `rv-in` (not `reveal` / `in`): the tour page
// keeps its own `.reveal` rules and the two must not meet.
const MOTION_CSS = `
@media (prefers-reduced-motion: no-preference){
 ${LIVE} .rv{opacity:0;transform:translateY(18px)}
 ${LIVE} .rv.rv-in{opacity:1;transform:none;transition:opacity .6s ease,transform .6s ease}
 ${LIVE} .page-fade{animation:pageFade .2s ease both}
 @view-transition{navigation:auto}
 ::view-transition-old(root),::view-transition-new(root){animation-duration:.2s}
}
@keyframes pageFade{from{opacity:0}to{opacity:1}}
@media print{.rv{opacity:1!important;transform:none!important}}
`;

// In <head>, so the snapshot carries it there: the browser reads the
// view-transition opt-in before the next page's first paint. Browsers
// without cross-document view transitions ignore the rule.
function ensureMotionStyle() {
  if (document.getElementById('site-motion')) return;
  const s = document.createElement('style');
  s.id = 'site-motion';
  s.textContent = MOTION_CSS;
  document.head.appendChild(s);
}

const REVEAL_MS = 600;
const STAGGER_MS = 90;

// Fade-up on scroll. Returns a ref for the container; every element inside
// it that matches `selector` and starts below the screen is hidden, then
// fades up (staggered among its siblings) when it scrolls into view.
// Elements already on screen at mount are left alone, so nothing above the
// fold blinks. `selector` may be a function, called at mount, that returns
// a selector or null.
export function useReveal(selector) {
  const ref = useRef(null);
  useEffect(() => {
    const root = ref.current;
    const sel = typeof selector === 'function' ? selector() : selector;
    if (!root || !sel || reducedMotion() || typeof IntersectionObserver !== 'function') return undefined;
    ensureMotionStyle();
    const fold = window.innerHeight * 0.95;
    const els = [...root.querySelectorAll(sel)].filter((el) => {
      const r = el.getBoundingClientRect();
      return (r.width > 0 || r.height > 0) && r.top > fold;
    });
    if (!els.length) return undefined;
    const set = new Set(els);
    const order = new Map();
    els.forEach((el) => {
      const sibs = [...el.parentElement.children].filter((c) => set.has(c));
      order.set(el, sibs.indexOf(el) % 4);
    });
    const timers = new Set();
    // Once shown, hand the element back to its own CSS (hover transitions).
    const settle = (el) => {
      el.classList.remove('rv', 'rv-in');
      el.style.transitionDelay = '';
    };
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        const el = e.target;
        io.unobserve(el);
        const delay = order.get(el) * STAGGER_MS;
        el.style.transitionDelay = `${delay}ms`;
        el.classList.add('rv-in');
        const t = setTimeout(() => { timers.delete(t); settle(el); }, delay + REVEAL_MS + 80);
        timers.add(t);
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
    els.forEach((el) => { el.classList.add('rv'); io.observe(el); });
    return () => {
      io.disconnect();
      timers.forEach(clearTimeout);
      els.forEach(settle);
    };
  // The selector is fixed for the life of a page.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return ref;
}

// The path of the last marketing page mounted in this document. A second
// page mounting means the visitor moved between pages without a reload.
let lastPath = null;

// One call per marketing page: `const rootRef = useSiteMotion('.card, .step')`
// and put the ref on the page's outer element.
//   - reveals (see useReveal)
//   - the cross-fade between pages. Links between marketing pages are full
//     page loads, handled by the view-transition opt-in in MOTION_CSS. A
//     client-side route change instead fades the new page in (.page-fade).
//     The first page of a document never fades: it is already on screen as
//     the static copy.
export function useSiteMotion(selector) {
  const ref = useReveal(selector);
  useLayoutEffect(() => {
    ensureMotionStyle();
    const el = ref.current;
    const path = window.location.pathname;
    const moved = lastPath !== null && lastPath !== path;
    lastPath = path;
    if (!moved || !el || reducedMotion()) return undefined;
    el.classList.add('page-fade');
    const t = setTimeout(() => el.classList.remove('page-fade'), 400);
    return () => { clearTimeout(t); el.classList.remove('page-fade'); };
  }, [ref]);
  return ref;
}
