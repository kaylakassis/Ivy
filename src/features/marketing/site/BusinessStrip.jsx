// A slowly moving strip of the kinds of business Ivy is built for, each one
// a link to its /for page. Everything on it is already true elsewhere on
// the site: the list is the /for directory (verticalsData.js). There are no
// customer names, quotes, logos or numbers here, on purpose.
//
// The list is kept here as slug + label pairs so the home page chunk does
// not carry the whole verticals file; tests/vertical-pages.test.mjs checks
// it against verticalsData.js (every /for page, same label).
//
// Motion is one CSS animation. It pauses on hover and on keyboard focus,
// the second copy that makes the loop seamless is hidden from screen
// readers and from the tab order, and with reduced motion (or with no
// JavaScript, where the build's freeze keeps animations paused) the strip
// is a plain wrapped list with every link showing.
export const STRIP_BUSINESSES = [
  ['massage-therapists', 'Massage therapists'],
  ['hair-stylists', 'Hair stylists & barbers'],
  ['personal-trainers', 'Personal trainers & fitness coaches'],
  ['coaches', 'Coaches & consultants'],
  ['photographers', 'Photographers'],
  ['tutors', 'Tutors'],
  ['estheticians', 'Estheticians'],
  ['cleaners', 'Cleaners & home-service pros'],
  ['nail-techs', 'Nail techs'],
  ['yoga-instructors', 'Yoga instructors'],
  ['consultants', 'Consultants'],
  ['lash-artists', 'Lash artists'],
  ['music-teachers', 'Music teachers'],
  ['dog-walkers', 'Dog walkers & pet sitters'],
  ['makeup-artists', 'Makeup artists'],
  ['life-coaches', 'Life coaches'],
  ['videographers', 'Videographers'],
  ['pilates-teachers', 'Pilates teachers'],
  ['handymen', 'Handymen'],
  ['tattoo-artists', 'Tattoo artists'],
  ['career-coaches', 'Career coaches'],
  ['freelance-designers', 'Freelance designers'],
  ['pet-groomers', 'Pet groomers'],
  ['doulas', 'Doulas & birth coaches'],
  ['copywriters', 'Copywriters'],
  ['event-planners', 'Event planners'],
  ['wedding-planners', 'Wedding planners'],
  ['real-estate-agents', 'Real-estate agents'],
];

export const STRIP_CSS = `
/* BUSINESS STRIP */
.site-root .bstrip{border-bottom:1px solid var(--border);padding:16px 0}
.site-root .bstrip-inner{display:flex;align-items:center;gap:18px}
.site-root .bstrip-label{flex:0 0 auto;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
.site-root .bstrip-view{flex:1;min-width:0;overflow:hidden;-webkit-mask-image:linear-gradient(90deg,transparent,#000 7%,#000 93%,transparent);mask-image:linear-gradient(90deg,transparent,#000 7%,#000 93%,transparent)}
.site-root .bstrip-track{display:flex;width:max-content}
.site-root .bstrip-track ul{display:flex;gap:10px;padding-right:10px;list-style:none;flex:0 0 auto}
.site-root .bstrip a{display:block;white-space:nowrap;font-size:13.5px;font-weight:500;color:var(--muted);background:var(--panel);border:1px solid var(--border);border-radius:999px;padding:7px 15px;transition:color .2s,border-color .2s}
.site-root .bstrip a:hover,.site-root .bstrip a:focus-visible{color:var(--lime);border-color:rgba(76,186,127,.45)}
@keyframes bstripMove{to{transform:translateX(-50%)}}
@media (prefers-reduced-motion: no-preference){
 .site-root .bstrip-track{animation:bstripMove 110s linear infinite}
 .site-root .bstrip-view:hover .bstrip-track,.site-root .bstrip-view:focus-within .bstrip-track{animation-play-state:paused}
}
@media (prefers-reduced-motion: reduce),(scripting: none){
 .site-root .bstrip-inner{flex-direction:column;gap:12px}
 .site-root .bstrip-view{-webkit-mask-image:none;mask-image:none;flex:none;width:100%}
 .site-root .bstrip-track{width:auto;animation:none}
 .site-root .bstrip-track ul{flex:1 1 auto;flex-wrap:wrap;justify-content:center;padding-right:0}
 .site-root .bstrip-track ul[aria-hidden]{display:none}
}
@media(max-width:560px){.site-root .bstrip-inner{gap:12px}.site-root .bstrip-label{font-size:11px}}
`;

export default function BusinessStrip() {
  // Keyboard focus on a link scrolls the clipped row to show it; put the
  // row back when focus leaves so the loop has no gap.
  const onBlur = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.scrollLeft = 0;
  };
  return (
    <div className="bstrip">
      <div className="container bstrip-inner">
        <span className="bstrip-label" id="bstrip-label">Built for</span>
        <div className="bstrip-view" onBlur={onBlur}>
          <div className="bstrip-track">
            <ul aria-labelledby="bstrip-label">
              {STRIP_BUSINESSES.map(([slug, label]) => (
                <li key={slug}><a href={`/for/${slug}`}>{label}</a></li>
              ))}
            </ul>
            <ul aria-hidden="true">
              {STRIP_BUSINESSES.map(([slug, label]) => (
                <li key={slug}><a href={`/for/${slug}`} tabIndex={-1}>{label}</a></li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
