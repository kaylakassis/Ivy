// Marketing home page, ported pixel-faithful from the ivy-site-handoff
// prototype (index.html). Chrome (nav/footer/sticky CTA/meta/fonts) comes
// from Chrome.jsx; page-specific CSS + interactivity live here.
import { useEffect, useRef, useState } from 'react';
import { SiteNav, SiteFooter, StickyCta, usePageMeta, useSiteFonts, BASE_CSS } from './Chrome.jsx';
import { TOOL_STACK, STACK_TOTAL, STACK_PRICES_AS_OF, MONTHLY_STACK_SAVINGS, IVY_PRICE, IVY_PRICE_ANNUAL, TRIAL_DAYS, ANNUAL_SAVINGS_PCT } from '../../../lib/pricing.js';
import { SITE_ORIGIN, OG_IMAGE } from '../../../lib/pageMeta.js';
import ProductVideo, { playProductVideo } from './ProductVideo.jsx';
import { SignupCta } from './Chrome.jsx';
import { APP_STORE_URL } from './AppStoreBadge.jsx';
import IvyAddressBand, { ADDRESS_CSS } from './IvyAddressBand.jsx';
import { LIVE, reducedMotion, useSiteMotion } from './motion.js';
import HomeStory, { STORY_CSS, PIN_MQ } from './HomeStory.jsx';
import { PeekCard, PEEK_CSS } from './FeaturePeek.jsx';
import BusinessStrip, { STRIP_CSS } from './BusinessStrip.jsx';

// Prices come from src/lib/pricing.js so the structured data can never
// disagree with the pricing page or the paywall.
const JSON_LD = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': `${SITE_ORIGIN}/#org`,
      name: 'Ivy',
      url: SITE_ORIGIN,
      logo: `${SITE_ORIGIN}/icon-512.png`,
      image: OG_IMAGE,
      description: 'Ivy is the all-in-one business platform for solopreneurs, with an AI assistant that does your busywork.',
      sameAs: [APP_STORE_URL],
    },
    {
      '@type': 'SoftwareApplication',
      name: 'Ivy',
      url: SITE_ORIGIN,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web, iOS, Android',
      installUrl: APP_STORE_URL,
      image: OG_IMAGE,
      description: "All-in-one business platform for solo service businesses: online booking, invoicing, client CRM, e-signature, two-way messaging, website builder, and an AI assistant that performs real tasks. Payments go directly to the owner's own Stripe account at Stripe's standard rate.",
      offers: [
        { '@type': 'Offer', price: String(IVY_PRICE), priceCurrency: 'USD', description: `$${IVY_PRICE} per week after a ${TRIAL_DAYS}-day free trial ($0 today)` },
        { '@type': 'Offer', price: String(IVY_PRICE_ANNUAL), priceCurrency: 'USD', description: `Annual plan, $${IVY_PRICE_ANNUAL}/year (save about ${ANNUAL_SAVINGS_PCT}%)` },
      ],
      publisher: { '@id': `${SITE_ORIGIN}/#org` },
    },
  ],
};

/* ---- Persona picker data: rewrites the pain cards per profession ---- */
const P = {
  default: {
    p1h: "The session was nine days ago.", p1p: "You've thought about it in the shower twice. Opening the invoice app, finding the client, retyping the line items - it keeps losing to literally everything else.",
    p2h: "2pm came and went. Nobody showed.", p2p: "No card on file, no reminder went out, and your cancellation policy lives in an Instagram bio nobody reads. That slot is just... gone.",
    p3h: "\"Did they ever sign the intake form?\"", p3p: "You're scrolling months of texts and three email accounts five minutes before the appointment, again.",
    p4h: "You notice two months too late.", p4p: "They used to book every three weeks. No falling-out, no goodbye - they just drifted, and nothing in your stack was watching."
  },
  therapist: {
    p1h: "Tuesday's session still isn't invoiced.", p1p: "Between sessions, notes, and actual life, the invoice keeps sliding to \"tonight\" - and tonight keeps not happening.",
    p2h: "Your 4pm didn't show. Again.", p2p: "That's a full session gone, no card on file, and a cancellation policy that's never once enforced itself.",
    p3h: "\"Did they return the intake paperwork?\"", p3p: "New client in ten minutes, and you're digging through your inbox for a consent form you're pretty sure you sent.",
    p4h: "A weekly client becomes a memory.", p4p: "They tapered off without a word. By the time you notice the gap in your calendar, it's been six weeks."
  },
  coach: {
    p1h: "The package ended. The invoice didn't go out.", p1p: "Session 6 of 6 wrapped last week. The renewal conversation and the final invoice are both still in your head, not their inbox.",
    p2h: "They \"forgot\" the call. You ate the hour.", p2p: "No reminder, no card on file, no rescheduling policy anyone can point to - just a blank Zoom room and a lost slot.",
    p3h: "\"Did they sign the coaching agreement?\"", p3p: "You're about to start session two and you're honestly not sure the contract ever came back signed.",
    p4h: "A client goes dark between packages.", p4p: "They finished strong, said they'd \"be in touch about round two,\" and vanished. Nothing followed up, because you're the follow-up system."
  },
  stylist: {
    p1h: "The color correction ran long - the charge didn't.", p1p: "You added product and an extra 40 minutes, then never updated the total. That's real money left on the chair.",
    p2h: "Saturday's 1pm ghosted your busiest day.", p2p: "Your best slot of the week, empty. No card on file, no deposit, and the no-show fee in your bio has never once been collected.",
    p3h: "\"Did they fill out the color history form?\"", p3p: "You're mixing in five minutes and still don't know about the box dye from last summer.",
    p4h: "A regular quietly switches chairs.", p4p: "Every six weeks for two years, then nothing. You spot it three months later - and by then rebooking feels awkward."
  },
  photographer: {
    p1h: "The gallery's delivered. The final invoice isn't.", p1p: "You nailed the shoot, edited for a week, sent the gallery - and the balance payment is still sitting in drafts.",
    p2h: "Golden hour, no client.", p2p: "They forgot the session. No deposit taken, no reminder sent, and the light you scouted for a week is gone.",
    p3h: "\"Did they sign the print release?\"", p3p: "The client's asking to publish, and you're excavating email threads to find whether the contract covered usage.",
    p4h: "Last year's wedding clients forgot you exist.", p4p: "Anniversary shoots, family sessions, referrals - all sitting in a spreadsheet you haven't opened since delivery."
  },
  trainer: {
    p1h: "Session 10 of the 10-pack happened. Nobody noticed.", p1p: "They're training on sessions they haven't bought yet, and the renewal invoice is still a mental note.",
    p2h: "6am slot. Empty gym. You still drove there.", p2p: "No card on file, no late-cancel fee, no reminder - just you, awake for nothing.",
    p3h: "\"Did they sign the liability waiver?\"", p3p: "New client's warming up and you're not 100% sure the PAR-Q ever came back.",
    p4h: "January's most motivated client is gone by March.", p4p: "They missed one week, then two. Nothing pinged you until the habit - and the revenue - was already gone."
  },
  contractor: {
    p1h: "The job's done. The invoice is \"tonight's problem.\"", p1p: "You finished Thursday, got pulled to the next site Friday, and the invoice is still riding around in your truck's mental glovebox.",
    p2h: "Homeowner wasn't home for the walkthrough.", p2p: "An hour of drive time, no confirmation the day before, and now the whole week's schedule dominoes.",
    p3h: "\"Did they sign off on the change order?\"", p3p: "Scope grew, price grew, and the approval lives in a text thread you'd rather not rely on if this goes sideways.",
    p4h: "Past clients don't call back - they Google.", p4p: "The kitchen you did two years ago needs a bathroom now. But you never followed up, so they're getting three new quotes."
  },
  tutor: {
    p1h: "Four sessions this month. Zero invoiced.", p1p: "The parents are lovely and would pay instantly - if the invoice existed anywhere except your intentions.",
    p2h: "Student no-showed. Parent forgot. You waited.", p2p: "No reminder went to the parent, no card on file, and your cancellation policy is a sentence you said once in September.",
    p3h: "\"Did the parents sign the agreement?\"", p3p: "Midterm season starts and you're not sure which families ever returned the tutoring contract.",
    p4h: "Summer comes, students vanish, fall is a gamble.", p4p: "Nothing reminds families to rebook for September - so every autumn you rebuild your roster from scratch."
  }
};

const PERSONAS = [
  ['default', 'Everyone'], ['therapist', 'Massage & bodywork'], ['coach', 'Coaches'],
  ['stylist', 'Stylists'], ['photographer', 'Photographers'], ['trainer', 'Trainers'],
  ['contractor', 'Contractors'], ['tutor', 'Tutors'],
];

// Persona tab → its /for page (slug in verticalsData.js, checked by
// tests/vertical-pages.test.mjs) and the words after "See Ivy for".
// "Everyone" and "Contractors" have no page of their own, so no link.
const PERSONA_PAGES = {
  therapist: ['massage-therapists', 'massage therapists'],
  coach: ['coaches', 'coaches & consultants'],
  stylist: ['hair-stylists', 'hair stylists & barbers'],
  photographer: ['photographers', 'photographers'],
  trainer: ['personal-trainers', 'personal trainers & fitness coaches'],
  tutor: ['tutors', 'tutors'],
};

/* ---- Interactive tour ---- */
const T = {
  quiet: {
    u: "Who's gone quiet lately?",
    a: "3 clients haven't booked in 30+ days: <b>Maya R.</b> (34 days), <b>Jordan T.</b> (31 days), and <b>Sam K.</b> (30 days). Together they usually book about $640/mo. Want me to draft check-in messages? You'd approve each one before it sends."
  },
  invoice: {
    u: "Invoice Sarah for 3 sessions at $120",
    a: "Draft ready: 3 × $120 = <b>$360</b>, due in 14 days, with your standard payment link. Nothing sends until you approve it.<div class='action'>✓ Draft invoice #1043 - Sarah M. - $360 · awaiting your OK</div>"
  },
  revenue: {
    u: "How's revenue this month?",
    a: "<b>$4,280</b> collected so far this month - up 12% from this point last month. <b>$720</b> is sitting in open invoices, and one ($180) goes overdue Thursday. Want me to queue a friendly reminder?"
  },
  workflow: {
    u: "Remind clients to rebook after 45 days",
    a: "Done - I built the automation:<div class='action'>⚡ When a client hits 45 days since last booking → send your rebooking message with your booking link</div>It's live. You can pause or edit it anytime, and you'll see everything it sends."
  }
};

// Free-text handling: match intent keywords to demo answers, honest fallback otherwise
function tourAnswer(q) {
  const s = q.toLowerCase();
  if (/quiet|ghost|haven't book|hasnt book|inactive|lapsed|win.?back|miss/.test(s)) return T.quiet.a;
  if (/invoice|bill|charge|payment link|owe/.test(s)) return T.invoice.a;
  if (/revenue|income|earn|money|numbers|sales|month/.test(s)) return T.revenue.a;
  if (/remind|rebook|workflow|automat|follow.?up/.test(s)) return T.workflow.a;
  if (/book|schedule|appoint|calendar|friday|monday|tomorrow/.test(s)) return "<b>✓ Booked.</b> I put it on the calendar with a confirmation and automatic reminders (1 day, 8 hours and 1 hour before). Want a deposit collected too?";
  if (/what can you|help|do you do|features/.test(s)) return "In the full app I work across your whole business: draft and send invoices, book sessions, chase quiet clients, build automations, answer questions from your live numbers, and more - about 30 real capabilities. Anything client-facing waits for your approval.";
  return "Great question - in the real app I'd answer that from your live business data (clients, calendar, invoices, numbers). This demo only has a small sample business, but that's exactly the kind of thing you can ask me once you're set up. Try one of the examples to see me in action!";
}

const TOUR_PROMPTS = [
  ['quiet', '"Who\'s gone quiet lately?"'],
  ['invoice', '"Invoice Sarah for 3 sessions at $120"'],
  ['revenue', '"How\'s revenue this month?"'],
  ['workflow', '"Remind clients to rebook after 45 days"'],
];

// The hero line "Ivy does your ___": the word retypes through these, all
// taken from the hero paragraph under it.
const DOING = ['invoicing', 'booking', 'follow-ups', 'contracts'];

// Hero chat replay, in ms from the start of a replay: clear, user message,
// typing, Ivy's reply, user message, typing, Ivy's reply.
const CHAT_STEPS = [0, 700, 1400, 2500, 3700, 4400, 5600];
const CHAT_FIRST_REPLAY = 13000; // after the page's own entrance has played
const CHAT_HOLD = 14000;         // how long the finished chat stays up

// Tool-stack section: the gap between one tool being struck out and the next.
const STRIKE_GAP = 260;

const PAGE_CSS = `
.site-root html{scroll-behavior:smooth}
.site-root .btn-dark{background:var(--ink);color:var(--lime);border:1px solid var(--border2)}
.site-root .btn-dark:hover{border-color:var(--lime)}
/* TYPE */
.site-root h1{font-size:clamp(38px,5.2vw,60px);letter-spacing:-.025em;line-height:1.08;margin-bottom:22px}
.site-root h2{font-size:clamp(30px,3.8vw,42px);letter-spacing:-.02em;line-height:1.15;margin-bottom:16px}
/* HERO */
.site-root .hero{padding:164px 0 90px;position:relative}
.site-root .hero::before{content:'';position:absolute;top:-200px;left:50%;transform:translateX(-50%);width:900px;height:600px;background:radial-gradient(ellipse,rgba(76,186,127,.09) 0%,transparent 65%);pointer-events:none}
.site-root .hero-inner{display:grid;grid-template-columns:1.05fr .95fr;gap:64px;align-items:center;position:relative}
.site-root .hero-sub{font-size:18px;color:var(--muted);max-width:520px;margin-bottom:32px}
.site-root .hero-sub strong{color:var(--text);font-weight:600}
.site-root .hero-ctas{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-bottom:16px}
.site-root .hero-tour{font-size:14px;color:var(--muted);text-decoration:none;padding:6px 2px}
.site-root .hero-tour:hover{color:var(--text)}
/* HERO: one word retypes. The word is drawn from data-w, so the page's
   text never changes; the width is reserved so nothing moves. */
.site-root .hero-doing{position:relative;display:flex;align-items:center;gap:10px;height:26px;margin:-6px 0 18px;font-size:15.5px;font-weight:500;color:var(--muted);white-space:nowrap}
.site-root .hero-doing::before{content:'';flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:var(--lime);box-shadow:0 0 0 4px rgba(76,186,127,.15)}
.site-root .hd-word{display:inline-block;min-width:6em;color:var(--lime);font-weight:600}
.site-root .hd-word::before{content:attr(data-w)}
.site-root .hd-word::after{content:'';display:inline-block;width:2px;height:1.05em;margin-left:2px;background:var(--lime);vertical-align:-.16em}
html[data-prerendered] .site-root .hd-word::before{content:"${DOING[0]}"}
@keyframes hdCaret{50%{opacity:0}}
@media (prefers-reduced-motion: no-preference){.site-root .hd-word::after{animation:hdCaret 1.1s steps(1) infinite}}
@media (prefers-reduced-motion: reduce),(scripting: none){.site-root .hd-word::after{display:none}}
/* CHAT DEMO */
.site-root .chat{background:var(--panel);border:1px solid var(--border2);border-radius:16px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.5)}
.site-root .chat-head{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid var(--border);background:var(--panel2)}
.site-root .chat-head .avatar{width:28px;height:28px;border-radius:8px;overflow:hidden;background:#042b25;display:flex;align-items:center;justify-content:center;font-size:13px;color:var(--ink);font-weight:700}
.site-root .chat-head .name{font-weight:600;font-size:14px;font-family:var(--head)}
.site-root .chat-head .status{font-size:12px;color:var(--lime);margin-left:auto;display:flex;align-items:center;gap:6px}
.site-root .chat-head .status::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--lime)}
.site-root .chat-body{padding:20px;display:flex;flex-direction:column;gap:14px;min-height:340px}
.site-root .msg{max-width:85%;padding:11px 15px;border-radius:12px;font-size:13.5px;line-height:1.55;opacity:0;transform:translateY(8px);animation:msgIn .45s forwards}
@keyframes msgIn{to{opacity:1;transform:none}}
.site-root .msg.user{align-self:flex-end;background:var(--tint);border:1px solid rgba(76,186,127,.3);border-bottom-right-radius:4px}
.site-root .msg.ivy{align-self:flex-start;background:var(--panel2);border:1px solid var(--border);border-bottom-left-radius:4px;color:var(--muted)}
.site-root .msg.ivy b{color:var(--text);font-weight:600}
.site-root .msg .action{display:flex;align-items:center;gap:8px;margin-top:10px;padding:9px 12px;background:rgba(76,186,127,.08);border:1px solid rgba(76,186,127,.25);border-radius:8px;font-size:12.5px;color:var(--lime)}
.site-root .slot{position:relative;align-self:flex-start;max-width:85%}
.site-root .slot .msg{max-width:100%}
.site-root .dots{position:absolute;left:0;top:0;display:flex;align-items:center;gap:5px;padding:15px;border-radius:12px;border-bottom-left-radius:4px;background:var(--panel2);border:1px solid var(--border);opacity:0;pointer-events:none;transition:opacity .25s ease}
.site-root .dots i{width:6px;height:6px;border-radius:50%;background:var(--dim)}
${LIVE} .site-root .dots.show{opacity:1}
.site-root .dots.first{animation:dotsOnce .5s both}
.site-root .dots.show i,.site-root .dots.first i{animation:dotHop 1s ease-in-out infinite}
.site-root .dots i:nth-child(2){animation-delay:.15s}
.site-root .dots i:nth-child(3){animation-delay:.3s}
@keyframes dotsOnce{0%{opacity:0}25%,80%{opacity:1}100%{opacity:0}}
@keyframes dotHop{0%,60%,100%{transform:none;opacity:.5}30%{transform:translateY(-3px);opacity:1}}
/* A replay's classes can be in the build snapshot (it is taken some
   seconds after load), so they only count once React owns the page. */
${LIVE} .site-root .msg.replay{animation:none;opacity:0;transform:translateY(8px);transition:opacity .35s ease,transform .35s ease}
${LIVE} .site-root .msg.replay.show{opacity:1;transform:none}
@media (prefers-reduced-motion: reduce),(scripting: none){
 .site-root .msg{animation:none;opacity:1;transform:none}
 .site-root .dots{display:none}
}
.site-root .chat-input{display:flex;gap:10px;padding:14px 18px;border-top:1px solid var(--border);background:var(--panel2)}
.site-root .chat-input .field{flex:1;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 14px;font-size:13px;color:var(--dim)}
.site-root .chat-input .send{width:38px;height:38px;border-radius:8px;background:var(--lime);display:flex;align-items:center;justify-content:center;color:var(--ink);font-weight:700}
/* STATS BAR */
.site-root .stats{border-top:1px solid var(--border);border-bottom:1px solid var(--border);background:var(--panel)}
.site-root .stats-inner{display:grid;grid-template-columns:repeat(4,1fr);gap:24px;padding:36px 0;text-align:center}
.site-root .stat .num{font-family:var(--head);font-size:30px;font-weight:600;letter-spacing:-.02em}
.site-root .stat .num.lime{color:var(--lime)}
.site-root .stat .lbl{font-size:13px;color:var(--dim);margin-top:2px}
/* SECTIONS */
.site-root section{padding:96px 0}
/* REPLACE GRID */
.site-root .replace-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-top:48px}
.site-root .replace-card{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:20px;transition:.2s;text-align:left}
.site-root .replace-card:hover{border-color:var(--border2);transform:translateY(-2px)}
.site-root .replace-card .tool{font-weight:600;font-size:15px}
/* The strike-through is a drawn line (it wraps with the text), so the
   section can strike the tools out one by one as it scrolls into view. */
.site-root .strike{background:linear-gradient(rgba(248,113,113,.75),rgba(248,113,113,.75)) no-repeat 0 56%/100% 2px}
${LIVE} .site-root .stack.ph-armed .strike{background-size:0 2px}
.site-root .stack.ph-strike .strike{transition:background-size .5s ease var(--d,0s)}
.site-root .replace-card .price{font-size:13px;color:var(--dim);margin-top:2px}
.site-root .replace-card .with{font-size:13px;color:var(--lime);margin-top:10px;font-weight:500}
.site-root .replace-total{margin-top:28px;display:flex;justify-content:center;gap:40px;align-items:baseline;flex-wrap:wrap}
.site-root .replace-total .old{font-size:20px;color:var(--dim);text-decoration:line-through}
.site-root .replace-total .new{font-family:var(--head);font-size:34px;font-weight:600;color:var(--lime)}
.site-root .replace-total .new small{font-size:15px;color:var(--muted);font-weight:400;font-family:Inter,sans-serif}
.site-root .replace-total .n{display:inline-block;text-align:right;font-variant-numeric:tabular-nums}
.site-root .replace-total .old{transition:text-decoration-color .4s ease}
.site-root .replace-total .new,.site-root .replace-total .new small{transition:opacity .4s ease}
${LIVE} .site-root .stack.ph-armed .replace-total .old,${LIVE} .site-root .stack.ph-strike .replace-total .old{text-decoration-color:transparent}
${LIVE} .site-root .stack.ph-armed .replace-total .new,${LIVE} .site-root .stack.ph-strike .replace-total .new{opacity:0}
.site-root .stack.ph-count .replace-total .new small{opacity:0}
/* FEATURES */
.site-root .feat-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:52px;text-align:left}
.site-root .feat{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:28px;transition:.25s}
.site-root .feat:hover{border-color:rgba(76,186,127,.4);background:var(--panel2)}
.site-root .feat .icon{width:42px;height:42px;border-radius:10px;background:var(--tint);border:1px solid rgba(76,186,127,.25);display:flex;align-items:center;justify-content:center;font-size:19px;margin-bottom:18px}
.site-root .feat h3{font-size:17px;margin-bottom:8px;font-weight:600}
.site-root .feat p{font-size:14px;color:var(--muted)}
.site-root .feat-kicker{margin-top:64px;font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--dim)}
.site-root .feat-kicker+.feat-grid{margin-top:52px}
.site-root .feat-more{margin-top:30px;font-size:14px}
/* IVY SECTION */
.site-root .ivy-grid{display:grid;grid-template-columns:1fr 1fr;gap:64px;align-items:center;margin-top:12px}
.site-root .ivy-list{display:flex;flex-direction:column;margin-top:36px}
.site-root .ivy-item{display:flex;gap:16px;padding:18px 0;border-bottom:1px solid var(--border)}
.site-root .ivy-item:last-child{border-bottom:none}
.site-root .ivy-item .n{font-family:var(--head);font-size:13px;color:var(--lime);padding-top:3px}
.site-root .ivy-item h4{font-size:16px;font-weight:600;margin-bottom:4px}
.site-root .ivy-item p{font-size:14px;color:var(--muted)}
.site-root .terminal{background:var(--bg);border:1px solid var(--border2);border-radius:14px;overflow:hidden;font-size:13.5px;box-shadow:0 24px 60px rgba(0,0,0,.45)}
.site-root .term-head{display:flex;gap:7px;padding:14px 16px;border-bottom:1px solid var(--border)}
.site-root .term-head span{width:11px;height:11px;border-radius:50%;background:var(--border2)}
.site-root .term-body{padding:20px;line-height:2}
.site-root .term-body .cmd{color:var(--text)}
.site-root .term-body .cmd::before{content:'you - ';color:var(--lime);font-weight:600}
.site-root .term-body .out{color:var(--muted)}
.site-root .term-body .out::before{content:'ivy - ';color:var(--dim);font-weight:600}
.site-root .term-body .ok{color:var(--lime)}
/* STEPS */
.site-root .steps{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:52px;text-align:left}
.site-root .step{background:var(--bg);border:1px solid var(--border);border-radius:14px;padding:30px}
.site-root .step .num{font-family:var(--head);font-size:13px;color:var(--lime);margin-bottom:16px;letter-spacing:.08em}
.site-root .step h3{font-size:18px;font-weight:600;margin-bottom:8px}
.site-root .step p{font-size:14px;color:var(--muted)}
/* PRICING TEASER - lime card like live site */
.site-root .price-card{max-width:520px;margin:52px auto 0;background:var(--lime);color:var(--ink);border-radius:18px;padding:42px;text-align:left;position:relative}
.site-root .price-card .plan{font-family:var(--head);font-size:22px;font-weight:600}
.site-root .price-card .plan-sub{font-size:14px;color:rgba(11,12,8,.7);margin-bottom:18px}
.site-root .price-card .amount{font-family:var(--head);font-size:52px;font-weight:600;letter-spacing:-.02em;line-height:1.1}
.site-root .price-card .terms{font-size:13.5px;color:rgba(11,12,8,.75);margin:8px 0 4px}
.site-root .price-card .annual{font-size:13.5px;color:rgba(11,12,8,.75);margin-bottom:22px}
.site-root .price-card .annual b{color:var(--ink)}
.site-root .price-card ul{list-style:none;margin:22px 0;display:grid;gap:9px}
.site-root .price-card li{font-size:14px;color:rgba(11,12,8,.85);display:flex;gap:9px}
.site-root .price-card li::before{content:'✓';font-weight:700}
.site-root .price-card .btn{background:var(--ink);color:var(--lime);width:100%;justify-content:center;text-decoration:underline;text-underline-offset:3px}
.site-root .price-card .fine{font-size:12.5px;color:rgba(11,12,8,.82);margin-top:12px;text-align:center}
/* CTA */
.site-root .cta-final{text-align:center;position:relative}
.site-root .cta-final::before{content:'';position:absolute;bottom:-100px;left:50%;transform:translateX(-50%);width:800px;height:400px;background:radial-gradient(ellipse,rgba(76,186,127,.08) 0%,transparent 65%);pointer-events:none}
/* VERTICALS LINE */
.site-root .verticals{font-size:13.5px;color:var(--dim);margin-top:18px}
.site-root .verticals b{color:var(--muted);font-weight:500}
/* AEO ANSWER BLOCK */
.site-root .answer{background:var(--panel);border:1px solid var(--border);border-left:3px solid var(--lime);border-radius:12px;padding:26px 30px;max-width:840px;margin:0 auto}
.site-root .answer p{font-size:15.5px;color:var(--muted)}
.site-root .answer p b{color:var(--text)}
/* PAIN SECTION */
.site-root .pain-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:48px;text-align:left}
.site-root .pain{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:28px}
.site-root .pain .t{font-size:12px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--dim);margin-bottom:12px}
.site-root .pain h3{font-size:18px;font-weight:600;margin-bottom:10px}
.site-root .pain p{font-size:14.5px;color:var(--muted);margin-bottom:14px}
.site-root .pain .fix{font-size:14px;color:var(--lime);font-weight:500;padding-top:12px;border-top:1px solid var(--border)}
/* FOUNDER NOTE */
.site-root .founder{max-width:720px;margin:0 auto;background:var(--panel);border:1px solid var(--border);border-radius:16px;padding:40px;text-align:left}
.site-root .founder .quote{font-family:var(--head);font-size:20px;line-height:1.5;color:var(--text);margin-bottom:22px;letter-spacing:-.01em}
.site-root .founder .quote .hl{color:var(--lime)}
.site-root .founder .who{display:flex;align-items:center;gap:14px}
.site-root .founder .who .av{width:44px;height:44px;border-radius:50%;background:var(--tint);border:1px solid rgba(76,186,127,.35);display:flex;align-items:center;justify-content:center;color:var(--lime);font-weight:700;font-family:var(--head)}
.site-root .founder .who b{display:block;font-size:15px}
.site-root .founder .who span{font-size:13px;color:var(--dim)}
/* PERSONA PICKER */
.site-root .personas{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:30px}
.site-root .persona{background:var(--panel);border:1px solid var(--border2);color:var(--muted);font-family:Inter,sans-serif;font-size:13.5px;font-weight:600;padding:8px 16px;border-radius:999px;cursor:pointer;transition:.2s}
.site-root .persona:hover{border-color:var(--lime);color:var(--text)}
.site-root .persona.on{background:var(--lime);border-color:var(--lime);color:var(--ink)}
/* INTERACTIVE TOUR */
.site-root .tour-wrap{display:grid;grid-template-columns:.9fr 1.1fr;gap:44px;align-items:start;margin-top:48px;text-align:left}
.site-root .tour-prompts{display:flex;flex-direction:column;gap:10px}
.site-root .tour-prompt{background:var(--panel);border:1px solid var(--border2);color:var(--text);font-family:Inter,sans-serif;font-size:14.5px;font-weight:500;padding:15px 18px;border-radius:12px;cursor:pointer;text-align:left;transition:.2s;display:flex;gap:10px;align-items:center}
.site-root .tour-prompt:hover{border-color:var(--lime)}
.site-root .tour-prompt.used{border-color:rgba(76,186,127,.4);color:var(--dim)}
.site-root .tour-prompt .arrow{margin-left:auto;color:var(--lime)}
.site-root .tour-note{font-size:12.5px;color:var(--dim);margin-top:14px}
.site-root .tour-chat{background:var(--panel);border:1px solid var(--border2);border-radius:16px;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.4)}
.site-root .tour-chat .chat-body{min-height:300px;max-height:420px;overflow-y:auto}
.site-root .msg.static{opacity:1;transform:none;animation:none}
.site-root .typing{align-self:flex-start;color:var(--dim);font-size:13px;padding:4px 2px}
@media(max-width:900px){.site-root .tour-wrap{grid-template-columns:1fr}}
.site-root .persona-page{min-height:24px;margin-top:26px;font-size:14.5px;font-weight:500}
.site-root .persona-page a:hover{opacity:.85}
@media(max-width:900px){
 .site-root .hero-inner,.site-root .ivy-grid{grid-template-columns:1fr;gap:44px}
 .site-root .feat-grid,.site-root .steps{grid-template-columns:1fr 1fr}
 .site-root .replace-grid,.site-root .pain-grid{grid-template-columns:1fr 1fr}
 .site-root .stats-inner{grid-template-columns:1fr 1fr;gap:28px}
}
@media(max-width:560px){.site-root .feat-grid,.site-root .steps,.site-root .pain-grid{grid-template-columns:1fr}}
` + STORY_CSS + PEEK_CSS + STRIP_CSS;

// "Ivy does your invoicing": the last word deletes and retypes. The word
// shown is the element's data-w attribute, drawn by CSS, so the text of the
// page (what the build snapshot and screen readers read) never changes;
// screen readers get the full sentence once, from the sr-only span.
function HeroDoing() {
  const wordRef = useRef(null);
  useEffect(() => {
    const el = wordRef.current;
    if (!el || reducedMotion()) return undefined;
    let timer = 0;
    let w = 0;
    let n = DOING[0].length;
    let typing = false;
    let visible = true;
    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([e]) => { visible = e.isIntersecting; })
      : null;
    io?.observe(el);
    const tick = () => {
      if (!visible || document.hidden) { timer = setTimeout(tick, 700); return; }
      let wait;
      if (typing) {
        n += 1;
        wait = 75;
        if (n === DOING[w].length) { typing = false; wait = 2100; }
      } else {
        n -= 1;
        wait = 38;
        if (n === 0) { typing = true; w = (w + 1) % DOING.length; wait = 260; }
      }
      el.dataset.w = DOING[w].slice(0, n);
      timer = setTimeout(tick, wait);
    };
    timer = setTimeout(tick, 2600);
    return () => { clearTimeout(timer); io?.disconnect(); el.dataset.w = DOING[0]; };
  }, []);
  return (
    <p className="hero-doing">
      <span className="sr-only">Ivy does your {DOING.slice(0, -1).join(', ')} and {DOING[DOING.length - 1]}.</span>
      <span aria-hidden="true">Ivy does your <span className="hd-word" ref={wordRef} data-w={DOING[0]}/></span>
    </p>
  );
}

// The hero chat. It plays once on load exactly as before (CSS animation),
// then every so often, while it is on screen, the same conversation clears
// and plays again with a typing indicator before each of Ivy's replies.
// The four messages are always in the page and always take up their space,
// so a replay moves nothing. (The persona picker has no chat of its own in
// `P`, so there is one conversation; none are invented per profession.)
function HeroChat() {
  const ref = useRef(null);
  // null: the first play. 0-6: where a replay has got to (see CHAT_STEPS).
  const [step, setStep] = useState(null);
  useEffect(() => {
    if (reducedMotion()) return undefined;
    let timers = [];
    let visible = true;
    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([e]) => { visible = e.isIntersecting; }, { threshold: 0.35 })
      : null;
    if (ref.current) io?.observe(ref.current);
    const later = (ms, fn) => timers.push(setTimeout(fn, ms));
    const replay = () => {
      timers = [];
      if (!visible || document.hidden) { later(2500, replay); return; }
      CHAT_STEPS.forEach((ms, i) => later(ms, () => setStep(i)));
      later(CHAT_STEPS[CHAT_STEPS.length - 1] + CHAT_HOLD, replay);
    };
    later(CHAT_FIRST_REPLAY, replay);
    return () => { timers.forEach(clearTimeout); io?.disconnect(); };
  }, []);
  const first = step === null;
  const msg = (who, at, delay) => (first
    ? { className: `msg ${who}`, style: { animationDelay: delay } }
    : { className: `msg ${who} replay${step >= at ? ' show' : ''}` });
  const dots = (at, delay) => (first
    ? { className: 'dots first', style: { animationDelay: delay } }
    : { className: `dots${step === at ? ' show' : ''}` });
  return (
    <div className="chat" ref={ref}>
      <div className="chat-head">
        <div className="avatar"><img src="/icon-512.png" alt="" style={{ width: '100%', height: '100%', display: 'block' }}/></div>
        <div className="name">Ivy</div>
        <div className="status">online</div>
      </div>
      <div className="chat-body">
        <div {...msg('user', 1, '.3s')}>Who's gone quiet lately?</div>
        <div className="slot">
          <span {...dots(2, '.5s')} aria-hidden="true"><i/><i/><i/></span>
          <div {...msg('ivy', 3, '1s')}><b>Sarah</b> is 22 days quiet, and <b>Jordan</b> and <b>Maya</b> haven't booked in 30+ days. Want me to send Sarah a check-in?</div>
        </div>
        <div {...msg('user', 4, '1.9s')}>Yes - and include my booking link</div>
        <div className="slot">
          <span {...dots(5, '2.2s')} aria-hidden="true"><i/><i/><i/></span>
          <div {...msg('ivy', 6, '2.7s')}>Draft ready for your approval:
            <div className="action">✓ check-in → Sarah + booking link</div>
            <div className="action">✓ drafts queued → Jordan, Maya</div>
          </div>
        </div>
      </div>
      <div className="chat-input">
        <div className="field">Ask Ivy anything…</div>
        <div className="send">↑</div>
      </div>
    </div>
  );
}

// The tool-stack section acts out its point: as it scrolls into view the
// tools are struck out one after another, then the total counts from the
// stack total down to Ivy's price. Every number is from src/lib/pricing.js
// and the finished state is exactly what the page shows with no JavaScript
// or with reduced motion (phase "static"). While the number counts, its
// "/week" label is hidden, so a monthly figure is never shown as weekly.
const IVY_PRICE_TEXT = '$' + IVY_PRICE;
function ToolStack() {
  const gridRef = useRef(null);
  const totalRef = useRef(null);
  const numRef = useRef(null);
  const [phase, setPhase] = useState('static'); // static | armed | strike | count | done
  useEffect(() => {
    const grid = gridRef.current;
    const num = numRef.current;
    if (!grid || !num || reducedMotion() || typeof IntersectionObserver !== 'function') return undefined;
    // Already on screen when the page loads: leave it finished.
    if (grid.getBoundingClientRect().top < window.innerHeight * 0.9) return undefined;
    let raf = 0;
    const timers = [];
    setPhase('armed');
    const count = () => {
      num.style.minWidth = `${num.offsetWidth}px`;
      num.textContent = '$' + STACK_TOTAL;
      setPhase('count');
      const dur = 1500;
      const t0 = performance.now();
      const frame = (t) => {
        const p = Math.min(1, (t - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 3);
        const v = STACK_TOTAL + (IVY_PRICE - STACK_TOTAL) * eased;
        if (p < 1) {
          num.textContent = '$' + (v >= 10 ? Math.round(v) : v.toFixed(2));
          raf = requestAnimationFrame(frame);
        } else {
          num.textContent = IVY_PRICE_TEXT;
          num.style.minWidth = '';
          setPhase('done');
        }
      };
      timers.push(setTimeout(() => { raf = requestAnimationFrame(frame); }, 450));
    };
    // The count waits for the total itself to be on screen (clear of the
    // phone's sticky button), so nobody misses it.
    const totalIo = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      totalIo.disconnect();
      count();
    }, { threshold: 0.8, rootMargin: '0px 0px -90px 0px' });
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      setPhase('strike');
      timers.push(setTimeout(() => totalIo.observe(totalRef.current), TOOL_STACK.length * STRIKE_GAP + 700));
    }, { threshold: 0.45 });
    io.observe(grid);
    return () => {
      io.disconnect();
      totalIo.disconnect();
      timers.forEach(clearTimeout);
      cancelAnimationFrame(raf);
      num.textContent = IVY_PRICE_TEXT;
      num.style.minWidth = '';
    };
  }, []);
  return (
    <div className={`stack ph-${phase}`}>
      <div className="replace-grid" ref={gridRef}>
        {TOOL_STACK.map((t, i) => (
          <div key={t.label} className="replace-card"><div className="tool"><span className="strike" style={{ '--d': `${300 + i * STRIKE_GAP}ms` }}>{t.label}</span></div><div className="price">${t.monthly}/mo</div><div className="with">{t.replaces}</div></div>
        ))}
      </div>
      <div className="replace-total" ref={totalRef}>
        <span className="old">{'$' + STACK_TOTAL}+/mo for a typical stack</span>
        <span className="new"><span className="n" ref={numRef}>{IVY_PRICE_TEXT}</span><small>/week · everything included</small></span>
      </div>
    </div>
  );
}

export default function SiteHome() {
  useSiteFonts();
  usePageMeta({
    title: 'Ivy - All-in-One Business Platform for Solopreneurs',
    description: 'All-in-one business platform for solo service businesses: booking, invoicing, CRM, e-signature, website builder, and an AI assistant that does your busywork.',
    canonical: `${SITE_ORIGIN}/`,
    ogType: 'website',
    jsonLd: JSON_LD,
  });

  // Fade-up reveals (shared with every other marketing page) and the
  // cross-fade between pages. The story's steps only fade up where they are
  // a stacked list; in the pinned layout they are already on screen.
  const rootRef = useSiteMotion(() => '.pain, .feat, .step, .replace-card, .ivy-item, .founder'
    + (window.matchMedia(PIN_MQ).matches ? '' : ', .story-step'));

  /* ---- Count-up stats (trigger once, on scroll into view) ---- */
  useEffect(() => {
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    function animateNum(el) {
      const start = parseFloat(el.dataset.start), end = parseFloat(el.dataset.end);
      const dec = +(el.dataset.decimals || 0);
      const pre = el.dataset.prefix || '', suf = el.dataset.suffix || '';
      const final = el.dataset.final;
      if (reduceMotion) { el.textContent = final; return; }
      const dur = 1300, t0 = performance.now();
      function frame(t) {
        const p = Math.min(1, (t - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 3); // ease-out cubic
        const val = start + (end - start) * eased;
        el.textContent = pre + val.toFixed(dec) + suf;
        if (p < 1) requestAnimationFrame(frame);
        else el.textContent = final;
      }
      requestAnimationFrame(frame);
    }
    const statNums = rootRef.current.querySelectorAll('.stat .num[data-end]');
    const statObs = new IntersectionObserver(entries => {
      entries.forEach(e => {
        if (e.isIntersecting) { animateNum(e.target); statObs.unobserve(e.target); }
      });
    }, { threshold: 0.5 });
    statNums.forEach(el => statObs.observe(el));
    return () => statObs.disconnect();
  }, [rootRef]);

  /* ---- Persona picker state ---- */
  const [persona, setPersona] = useState('default');
  const d = P[persona];
  const personaPage = PERSONA_PAGES[persona];

  /* ---- Interactive tour state ---- */
  const [messages, setMessages] = useState([]);
  const [typing, setTyping] = useState(false);
  const [used, setUsed] = useState([]);
  const [tourInput, setTourInput] = useState('');
  const tourBodyRef = useRef(null);
  const timersRef = useRef([]);

  useEffect(() => () => timersRef.current.forEach(clearTimeout), []);

  useEffect(() => {
    const el = tourBodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, typing]);

  function tourReply(userText, replyHtml) {
    setMessages(m => [...m, { who: 'user', text: userText }]);
    setTyping(true);
    timersRef.current.push(setTimeout(() => {
      setTyping(false);
      setMessages(m => [...m, { who: 'ivy', html: replyHtml }]);
    }, 700));
  }

  function onPrompt(key) {
    const t = T[key]; if (!t) return;
    setUsed(u => (u.includes(key) ? u : [...u, key]));
    tourReply(t.u, t.a);
  }

  function tourSubmit() {
    const q = tourInput.trim();
    if (!q) return;
    setTourInput('');
    tourReply(q, tourAnswer(q));
  }

  return (
    <div className="site-root" ref={rootRef}>
      <style>{BASE_CSS + PAGE_CSS + ADDRESS_CSS}</style>
      <SiteNav active="/" />

      <header className="hero">
        <div className="container hero-inner">
          <div>
            <span className="eyebrow">All-in-one, for solopreneurs</span>
            <h1>The business platform with an AI that <em className="lime" style={{ fontStyle: 'normal' }}>does</em> the work.</h1>
            <HeroDoing/>
            <p className="hero-sub">Meet Ivy. She knows your clients, your numbers, and your calendar - and she actually <strong>does your busywork</strong>: invoicing, booking, follow-ups, contracts, and more. One workspace, <strong>one plan</strong>.</p>
            <div className="hero-ctas">
              <SignupCta className="btn btn-primary">Start your 14-day free trial</SignupCta>
              <a href="#video" className="btn btn-ghost" onClick={playProductVideo}>▶&nbsp; Watch the video · 0:30</a>
              <a href="/tour" className="hero-tour">or take the tour →</a>
            </div>
            <p className="trust">$0 today, card needed to start · Cancel anytime · Your money goes straight to your Stripe - we never touch it</p>
            <p className="verticals">Built for <b>massage therapists</b>, <b>coaches</b>, <b>stylists</b>, <b>photographers</b>, <b>personal trainers</b>, <b>contractors</b>, <b>tutors</b> - and every other business of one.</p>
          </div>
          <HeroChat/>
        </div>
      </header>

      <div className="stats">
        <div className="container stats-inner">
          <div className="stat"><div className="num lime" data-start="0" data-end="8.99" data-decimals="2" data-prefix="$" data-final="$8.99">$8.99</div><div className="lbl">per week, everything included</div></div>
          <div className="stat"><div className="num" data-start="0" data-end={MONTHLY_STACK_SAVINGS} data-prefix="$" data-final={'$' + MONTHLY_STACK_SAVINGS}>{'$' + MONTHLY_STACK_SAVINGS}</div><div className="lbl">a month less than a typical tool stack</div></div>
          <div className="stat"><div className="num" data-start="0" data-end={TOOL_STACK.length} data-suffix=" tools" data-final={TOOL_STACK.length + ' tools'}>{TOOL_STACK.length} tools</div><div className="lbl">replaced with one login</div></div>
          <div className="stat"><div className="num" data-start="0" data-end="14" data-suffix=" days" data-final="14 days">14 days</div><div className="lbl">free trial, $0 today</div></div>
        </div>
      </div>

      <BusinessStrip/>

      <ProductVideo/>

      <section style={{ padding: '56px 0 0' }}>
        <div className="container">
          <div className="answer">
            <p><b>What is Ivy?</b> Ivy (joinivy.ai) is an all-in-one business platform for solopreneurs - solo service-business owners like massage therapists, coaches, stylists, photographers, personal trainers, contractors, and tutors. It combines online booking, invoicing, client CRM, e-signature, two-way messaging, and a website builder with an AI assistant that performs real tasks on your behalf. Ivy costs $8.99/week after a 14-day free trial (or $374.99/year) with payments going directly to your own Stripe account at Stripe's standard rate.</p>
          </div>
        </div>
      </section>

      <section>
        <div className="container center">
          <span className="eyebrow">Sound familiar?</span>
          <h2>It's 11pm and you're still doing admin.</h2>
          <p className="section-sub">You didn't start your business to become a part-time software administrator. But somewhere between the booking app, the invoice app, and the texts, that's what happened.</p>
          <div className="personas">
            {PERSONAS.map(([key, label]) => (
              <button
                key={key}
                className={`persona${persona === key ? ' on' : ''}`}
                onClick={() => setPersona(key)}
              >{label}</button>
            ))}
          </div>
          <div className="pain-grid">
            <div className="pain">
              <div className="t">The invoice you keep meaning to send</div>
              <h3>{d.p1h}</h3>
              <p>{d.p1p}</p>
              <div className="fix">→ Ivy drafts it the moment the session completes. You tap send.</div>
            </div>
            <div className="pain">
              <div className="t">The no-show that cost you real money</div>
              <h3>{d.p2h}</h3>
              <p>{d.p2p}</p>
              <div className="fix">→ Card on file + automatic email and SMS reminders. Your policy enforces itself.</div>
            </div>
            <div className="pain">
              <div className="t">The paperwork hunt</div>
              <h3>{d.p3h}</h3>
              <p>{d.p3p}</p>
              <div className="fix">→ Forms and waivers auto-send at booking and attach to the client - signed, stamped, findable.</div>
            </div>
            <div className="pain">
              <div className="t">The client who quietly disappeared</div>
              <h3>{d.p4h}</h3>
              <p>{d.p4p}</p>
              <div className="fix">→ Ivy watches. "Sarah's 22 days quiet - want me to send a check-in?"</div>
            </div>
          </div>
          <p className="persona-page">
            {personaPage && <a href={`/for/${personaPage[0]}`} className="lime">See Ivy for {personaPage[1]} →</a>}
          </p>
        </div>
      </section>

      <section className="alt">
        <div className="container center">
          <span className="eyebrow">One price. Every tool you'd otherwise piece together.</span>
          <h2>A typical tool stack adds up to {'$' + STACK_TOTAL}/month or more.</h2>
          <p className="section-sub">Booking in one app, invoices in another, contracts in a third. Here's what a typical setup of separate tools costs at entry-level prices. Ivy does each of them, then makes them talk to each other, so booking → invoice → message → follow-up is one fluid motion.</p>
          <ToolStack/>
          <p className="stack-note" style={{ marginTop: 14, fontSize: 12.5, color: 'var(--muted, #8a9a93)' }}>Entry-level list prices on monthly billing, as of {STACK_PRICES_AS_OF}.</p>
        </div>
      </section>

      <section>
        <div className="container">
          <span className="eyebrow">Meet Ivy</span>
          <h2>AI that does the work, not a chatbot.</h2>
          <div className="ivy-grid">
            <div>
              <p className="section-sub">Ivy sees your real numbers - revenue this month, active clients, who's gone quiet, what's overdue - and answers in plain English with specific actions. Not "consider engaging your top customers" but "send Sarah a check-in; she's 22 days quiet."</p>
              <div className="ivy-list">
                <div className="ivy-item"><span className="n">01</span><div><h4>Knows your business</h4><p>"How's revenue this month?" "Who's overdue?" "What's on Thursday?" Instant answers from your live data - and only yours.</p></div></div>
                <div className="ivy-item"><span className="n">02</span><div><h4>Has tools, uses them</h4><p>Tell her to draft a thank-you to a client who just paid and send it through the portal - she'll do all of it.</p></div></div>
                <div className="ivy-item"><span className="n">03</span><div><h4>Quietly nudges</h4><p>"Sarah hasn't booked in three weeks; want me to send a check-in?" Ivy surfaces lost revenue before it's lost.</p></div></div>
                <div className="ivy-item"><span className="n">04</span><div><h4>Asks before it sends</h4><p>Anything that reaches a client - messages, invoices, contracts - waits for your one-tap approval.</p></div></div>
              </div>
            </div>
            <div className="terminal">
              <div className="term-head"><span></span><span></span><span></span></div>
              <div className="term-body">
                <div className="cmd">invoice Sarah for 3 sessions at $120</div>
                <div className="out">Draft created - 3 × $120 = $360, due in 14 days. <span className="ok">Send it?</span></div>
                <div className="cmd">yes, and remind her if it goes overdue</div>
                <div className="out"><span className="ok">✓ Invoice sent.</span> Overdue reminders are already automatic - I'll nudge you both if it slips.</div>
                <div className="cmd">book Marcus for Friday 2pm</div>
                <div className="out"><span className="ok">✓ Booked.</span> Confirmation and reminders are scheduled.</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="alt" id="tour">
        <div className="container center">
          <span className="eyebrow">Try Ivy right now</span>
          <h2>Don't take our word for it. Ask.</h2>
          <p className="section-sub">Type anything, or grab an example below - no signup, no email, no sales call. In the real app, Ivy answers from your live business data.</p>
          <div className="tour-wrap">
            <div>
              <p style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '.1em', textTransform: 'uppercase', color: 'var(--dim)', marginBottom: '10px', textAlign: 'left' }}>Some ideas to start</p>
              <div className="tour-prompts">
                {TOUR_PROMPTS.map(([key, label]) => (
                  <button
                    key={key}
                    className={`tour-prompt${used.includes(key) ? ' used' : ''}`}
                    onClick={() => onPrompt(key)}
                  >{label}<span className="arrow">→</span></button>
                ))}
              </div>
              <p className="tour-note">These are just examples - in the real Ivy you type whatever you need, and she works on your actual data. This demo runs on a sample business. Anything that reaches a client always waits for your approval.</p>
            </div>
            <div className="tour-chat">
              <div className="chat-head">
                <div className="avatar"><img src="/icon-512.png" alt="" style={{ width: '100%', height: '100%', display: 'block' }}/></div>
                <div className="name">Ivy</div>
                <div className="status">online</div>
              </div>
              <div className="chat-body" ref={tourBodyRef}>
                <div className="msg ivy static">Hi! I'm Ivy. Ask me anything about running the sample business - or grab an example on the left.</div>
                {messages.map((m, i) => (
                  m.who === 'user'
                    ? <div key={i} className="msg user static">{m.text}</div>
                    : <div key={i} className="msg ivy static" dangerouslySetInnerHTML={{ __html: m.html }} />
                ))}
                {typing && <div className="typing">Ivy is typing…</div>}
              </div>
              <div className="chat-input">
                <input
                  className="field"
                  type="text"
                  placeholder="Ask Ivy anything…"
                  aria-label="Ask Ivy"
                  style={{ fontFamily: 'Inter,sans-serif', color: 'var(--text)', outline: 'none' }}
                  value={tourInput}
                  onChange={e => setTourInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') tourSubmit(); }}
                />
                <button className="send" aria-label="Send" style={{ border: 'none', cursor: 'pointer' }} onClick={tourSubmit}>↑</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section>
        <HomeStory>
          <span className="eyebrow">Everything included</span>
          <h2>One login. The whole business.</h2>
          <p className="section-sub">Every feature ships in the one plan. No tiers, no add-ons, no per-seat math.</p>
        </HomeStory>
        <div className="container center">
          <p className="feat-kicker">Everything in the plan</p>
          <div className="feat-grid">
            <PeekCard className="feat" kind="booking" title="Online booking"><div className="icon">📅</div><h3>Online booking</h3><p>A public booking page clients use without logging in - services, packages, deposits, and automatic email + SMS reminders.</p></PeekCard>
            <PeekCard className="feat" kind="invoice" title="Branded invoices + recurring billing"><div className="icon">🧾</div><h3>Branded invoices + recurring billing</h3><p>Invoices, quotes, card on file + auto-charges, and public pay links - straight to your own Stripe account.</p></PeekCard>
            <PeekCard className="feat" kind="clients" title="Unlimited clients + pipeline"><div className="icon">👥</div><h3>Unlimited clients + pipeline</h3><p>Every client's bookings, invoices, documents, notes, and messages in one place. Import from CSV in minutes.</p></PeekCard>
            <PeekCard className="feat" kind="esign" title="Documents + e-signature"><div className="icon">✍️</div><h3>Documents + e-signature</h3><p>Waivers, intakes, and agreements - built from templates or your own PDFs, auto-sent on booking, legally binding.</p></PeekCard>
            <PeekCard className="feat" kind="messages" title="Two-way client messaging"><div className="icon">💬</div><h3>Two-way client messaging</h3><p>Direct and group threads with photos, voice memos, and auto-transcription. Replies land in your clients' free portal.</p></PeekCard>
            <PeekCard className="feat" kind="website" title="Website builder + your own Ivy address"><div className="icon">🌐</div><h3>Website builder + your own Ivy address</h3><p>Drag-and-drop pages live at joinivy.ai/yourbusiness, SEO built in. Site forms turn visitors into leads automatically.</p></PeekCard>
            <PeekCard className="feat" kind="workflows" title="Workflows + automated reminders"><div className="icon">⚡</div><h3>Workflows + automated reminders</h3><p>"When a booking completes, wait 2 days, then ask for a review." Describe the rule - Ivy builds the workflow.</p></PeekCard>
            <PeekCard className="feat" kind="memberships" title="Memberships, packages & gift cards"><div className="icon">💳</div><h3>Memberships, packages & gift cards</h3><p>Recurring revenue built in - plus in-person QR checkout, and reviews + rewards.</p></PeekCard>
            <PeekCard className="feat" kind="goals" title="Goals + finance dashboard"><div className="icon">📊</div><h3>Goals + finance dashboard</h3><p>Revenue and goals at a glance, and a year-end income export that works with QuickBooks and Xero.</p></PeekCard>
          </div>
          <p className="feat-more"><a href="/features" className="lime">See everything Ivy does →</a></p>
        </div>
      </section>

      <IvyAddressBand/>

      <section className="alt">
        <div className="container center">
          <span className="eyebrow">Getting started</span>
          <h2>Just a few minutes to set up.</h2>
          <div className="steps">
            <div className="step"><div className="num">STEP 01</div><h3>Set up in minutes</h3><p>Guided onboarding walks you through services, availability, branding, and connecting your Stripe. Save and resume anytime.</p></div>
            <div className="step"><div className="num">STEP 02</div><h3>Share one link</h3><p>Your booking page and website go live instantly. Clients book, pay deposits, fill intake forms, and sign - in one flow.</p></div>
            <div className="step"><div className="num">STEP 03</div><h3>Let Ivy work</h3><p>Reminders, follow-ups, overdue nudges, and review requests run on autopilot. Ask Ivy for anything else.</p></div>
          </div>
        </div>
      </section>

      <section>
        <div className="container center">
          <span className="eyebrow">Simple pricing</span>
          <h2>One plan, no per-seat math.</h2>
          <div className="price-card">
            <div className="plan">Ivy</div>
            <div className="plan-sub">Everything to run your business, in one place.</div>
            <div className="amount">14 days free</div>
            <p className="terms">then $8.99 / week once you subscribe. No per-seat math, no add-ons.</p>
            <p className="annual">Or save with annual - <b>$374.99/yr</b> (save about 20%).</p>
            <ul>
              <li>Unlimited clients + pipeline</li>
              <li>Ivy AI assistant: 600 messages a month, chat + actions</li>
              <li>Stripe payments, settled in your own account</li>
              <li>Free client portal - forever</li>
            </ul>
            <SignupCta className="btn" waitlistLabel="Join the waitlist →">Start your 14-day free trial →</SignupCta>
            <p className="fine">$0 today · Cancel anytime</p>
          </div>
          <p style={{ marginTop: '22px', fontSize: '14px' }}><a href="/pricing" className="lime">See full pricing + ROI calculator →</a></p>
        </div>
      </section>

      <section className="alt">
        <div className="container">
          <div className="founder">
            <p className="quote">"I built Ivy because I ran my business the duct-tape way - five apps, five bills, and invoices I sent at 11pm. <span className="hl">Software for businesses of one shouldn't feel like a second job.</span> Admin should never be the reason a great business doesn't make it."</p>
            <div className="who">
              <div className="av">K</div>
              <div><b>Kayla</b><span>Founder, Ivy · joinivy.ai</span></div>
            </div>
          </div>
        </div>
      </section>

      <section className="cta-final">
        <div className="container">
          <span className="eyebrow">Try it</span>
          <h2>Bring one client in.<br />See if it feels <span className="lime">different</span>.</h2>
          <p className="section-sub" style={{ margin: '0 auto 34px' }}>14 days free, $0 today, just a few minutes to set up - at joinivy.ai.</p>
          <SignupCta className="btn btn-primary">Start your 14-day free trial</SignupCta>
          <p className="trust" style={{ marginTop: '14px' }}>$0 today · Cancel anytime</p>
        </div>
      </section>

      <SiteFooter />
      <StickyCta />
    </div>
  );
}
