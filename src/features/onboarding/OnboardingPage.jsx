// /onboarding - the universal save-and-resume setup wizard.
//
// Ten steps. Each is independent and auto-saves through its real API
// (PATCH /calendar for business basics, PUT /calendar/services, etc.)
// AND posts a tiny navigational state update to /api/onboarding/state
// so closing the tab mid-flow resumes exactly where the owner left off
// on next sign-in.
//
// Step ids (kept in sync with VALID_STEPS in api/onboarding/state.js):
//   welcome      → intro slide, "let's get you set up"
//   business     → name, handle (slug), tagline, category
//   about        → goals + pain points (with instant validation payoff)
//   services     → at least one service to be bookable
//   availability → weekday windows
//   switch       → "Switching to Ivy?" bring clients over from another app (optional)
//   payments     → Stripe Connect (optional, can skip)
//   branding     → logo + accent color (optional)
//   first_client → manual add OR import (optional; counts as done when
//                  clients were imported on the switch step)
//   website      → pick template + publish (optional)
//   impact       → "here's what Ivy sees for you" personalized proof
//   done         → celebrate + route to dashboard
//
// The beginning is required: welcome, business (name + handle) and the
// About step's core questions (goals, what's draining them, stage, where
// the business is based, how they heard about Ivy). Everything after that
// is setup and every setup step offers "Skip for now", which records the
// step into skippedSteps so the dashboard checklist keeps nudging until
// it's actually done. "Save & exit" (setup steps only) exits without
// marking the wizard complete; the next sign-in resumes here.
//
// Required answers are enforced HERE, in the UI. The server only checks
// shape and allowlists, so older app builds that never send the newer
// answers keep saving fine.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { browserTimeZone, tzDisplay } from '../../lib/timezones.js';
import { useNavigate, useLocation } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import ResendVerifyLink from '../../components/ResendVerifyLink.jsx';
import { api, apiUrl } from '../../lib/api.js';
import { isNative } from '../../lib/platform.js';
import { openInSystemBrowser } from '../../lib/native.js';
import { useTweaks } from '../../lib/tweaks.js';
import { useAuth } from '../../lib/auth.jsx';
import { useUserContext } from '../../lib/userContext.jsx';
import { publicOrigin } from '../../lib/publicUrl.js';
import { CATEGORIES, SERVICE_PACKS } from '../../lib/categories.js';
import IvyGuidedSetup from './IvyGuidedSetup.jsx';
import ReadyStep from './ReadyStep.jsx';
import { TRIAL_DAYS, IVY_PRICE, STACK_TOTAL, IVY_PRICE_MONTHLY_EQUIV } from '../../lib/pricing.js';
import { computeImpact } from './impact.js';
import SwitchStep from './SwitchStep.jsx';
import {
  OTHER, validateAbout, aboutPayload, aboutFromProfile, scrollToFirstError,
  ChoiceField, LocationField, HeardFromField,
  GOAL_OPTIONS, CHALLENGE_OPTIONS, STAGE_OPTIONS,
} from './aboutFields.jsx';

import { labelled } from '../../lib/labelled.js';
import NotABusiness from '../../components/NotABusiness.jsx';
import Paywall from '../billing/Paywall.jsx';
// OTHER / OUTSIDE_US sentinels, validation and the save payload for the
// About step live in aboutFields.jsx (shared with the dashboard prompt).

// Steps that must be answered before setup starts. "Save & exit" is
// hidden on these so the core answers can't be skipped. It also stays
// hidden on later steps until the About answers are complete (an owner
// resuming from an older app build can be past About with nothing
// answered), unless a save failed, so a broken network never traps anyone.
const REQUIRED_STEPS = new Set(['welcome', 'business', 'about']);

// Step set per business type. 'both' keeps every step so existing
// workspaces aren't affected; 'service' removes the first_product
// step (irrelevant to pure-service); 'product' removes services +
// availability (they don't take appointments) and inserts a
// lightweight first_product step in their place.
function stepsFor(businessType) {
  const base = [
    { id: 'welcome',      label: 'Welcome',         optional: false },
    { id: 'business',     label: 'Business',        optional: false },
    { id: 'about',        label: 'About you',       optional: false },
  ];
  // "Switching to Ivy?" sits right after services exist, so imported
  // appointments can be matched to a service.
  const SWITCH = { id: 'switch', label: 'Switching to Ivy?', optional: true };
  // Setup steps from here on are all skippable ("Skip for now"); the
  // dashboard's "Finish setting up" checklist picks up anything skipped.
  if (businessType === 'product') {
    base.push({ id: 'first_product', label: 'First product', optional: true });
    base.push(SWITCH);
  } else {
    base.push({ id: 'services',     label: 'Services',     optional: true });
    base.push({ id: 'availability', label: 'Availability', optional: true });
    base.push(SWITCH);
    if (businessType === 'both') {
      base.push({ id: 'first_product', label: 'First product', optional: true });
    }
  }
  base.push(
    { id: 'payments',     label: 'Payments',        optional: true  },
    { id: 'branding',     label: 'Branding',        optional: true  },
    { id: 'first_client', label: 'First client',    optional: true  },
    { id: 'website',      label: 'Website',         optional: true  },
    { id: 'impact',       label: 'Your upside',     optional: false },
  );
  // "Your business is ready": Ivy's drafts (booking link, website, first
  // invoice) from the answers above, each with one action. Built around a
  // bookable service, so a product-only business skips it.
  if (businessType !== 'product') base.push({ id: 'ready', label: 'Ready', optional: false });
  base.push(
    { id: 'done',         label: 'Done',            optional: false },
  );
  return base;
}

// Legacy export - defaults to the full set so any unrelated import
// (none today, but defense-in-depth) keeps working.
const STEPS = stepsFor('both');

const WEEKDAYS = [
  { idx: 1, short: 'Mon', long: 'Monday' },
  { idx: 2, short: 'Tue', long: 'Tuesday' },
  { idx: 3, short: 'Wed', long: 'Wednesday' },
  { idx: 4, short: 'Thu', long: 'Thursday' },
  { idx: 5, short: 'Fri', long: 'Friday' },
  { idx: 6, short: 'Sat', long: 'Saturday' },
  { idx: 0, short: 'Sun', long: 'Sunday' },
];

const DEFAULT_AVAIL = {
  1: [{ start: 540, end: 1020 }], 2: [{ start: 540, end: 1020 }],
  3: [{ start: 540, end: 1020 }], 4: [{ start: 540, end: 1020 }],
  5: [{ start: 540, end: 1020 }],
};

function slugify(s) {
  return String(s || '').toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function prettifyError(e) {
  return e?.message || 'Something went wrong.';
}

// No answer, or the server itself failed (not a "that handle is taken"
// kind of answer the owner can fix).
function isServerTrouble(e) {
  const st = Number(e?.status);
  return !st || st >= 500;
}

// Setup is free to use for a limited time (the server's setup grace
// period). When that time is over and the wizard was never finished, every
// save the wizard makes would be refused, so the owner gets the paywall
// here instead of steps that cannot save. Once a plan or trial is running
// the wizard comes back where they left off. On a risk hold the wizard
// stays (subscribing would not unlock anything; the app shell says so).
export default function OnboardingPage() {
  const { ctx, refresh } = useUserContext();
  const walled = !!(ctx?.isOwner && ctx?.owns?.setupGraceEnded
    && !ctx?.subscription?.isActive && !ctx?.subscription?.onHold);
  // Same body class the app shell sets: locks the page behind the wall.
  useEffect(() => {
    if (!walled) return undefined;
    document.body.classList.add('app-walled');
    return () => document.body.classList.remove('app-walled');
  }, [walled]);
  if (walled) return <Paywall ctx={ctx} onRefresh={refresh}/>;
  return <OnboardingWizard/>;
}

function OnboardingWizard() {
  const [tweaks] = useTweaks();
  const { user } = useAuth();
  const { ctx } = useUserContext();
  const nav = useNavigate();
  const location = useLocation();
  // "Replay setup" entry point (Account → Replay setup) lands here with
  // ?replay=1. Start the wizard fresh at 'welcome' instead of resuming the
  // owner's last saved step - and we never touch onboarded_at, so an
  // already-onboarded owner can walk through again and closing it midway
  // never re-traps them behind the onboarding gate.
  const isReplay = new URLSearchParams(location.search).get('replay') === '1';

  // Navigational state - synced to /api/onboarding/state. completedSteps
  // grows as the owner advances; skippedSteps tracks explicit "do this
  // later" actions; currentStep is the step the resume-on-signin path
  // jumps to.
  const [stateLoaded, setStateLoaded] = useState(false);
  const [currentStep, setCurrentStep] = useState('welcome');
  const [completedSteps, setCompletedSteps] = useState([]);
  const [skippedSteps, setSkippedSteps]     = useState([]);
  const [businessType, setBusinessType]     = useState('both');
  // "Let Ivy set me up": the guided conversational first run. When true we
  // render IvyGuidedSetup instead of the manual wizard chrome. The wizard
  // stays as the "I'll set it up myself" fallback.
  const [ivyMode, setIvyMode] = useState(false);
  // Ivy-guided path: true once the required About answers are in (asked
  // before Ivy's chat starts).
  const [ivyAboutDone, setIvyAboutDone] = useState(false);
  // First-product draft (only used when businessType !== 'service').
  const [productDraft, setProductDraft]     = useState({ name: '', price: '', description: '' });
  const [productCreated, setProductCreated] = useState(false);

  // Form state - pre-filled from existing settings on mount so re-
  // entering doesn't blow away earlier work.
  const [bizName, setBizName]   = useState('');
  const [slug, setSlug]         = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [tagline, setTagline]   = useState('');
  const [category, setCategory] = useState(null);
  const [services, setServices] = useState([]);
  const [draft, setDraft] = useState({ name: '', durationMinutes: 60, price: '' });
  const [availability, setAvailability] = useState(DEFAULT_AVAIL);
  const [stripeStatus, setStripeStatus] = useState(null);
  const [branding, setBranding] = useState({ logoUrl: '', accent: '' });
  const [clientDraft, setClientDraft] = useState({ name: '', email: '', phone: '' });
  const [clientsCount, setClientsCount] = useState(0);
  // "Switching to Ivy?" answer (whitelisted server-side) and a line about
  // what was imported on that step, if anything.
  const [switchFrom, setSwitchFrom] = useState(null);
  const [switchImported, setSwitchImported] = useState(null);
  const [websiteStatus, setWebsiteStatus] = useState(null);
  const [websiteTemplate, setWebsiteTemplate] = useState('');
  // "About you" answers - preset ids + free text. Persisted to
  // workspace_profile; feeds Ivy personalization + admin aggregates.
  // Multi-select arrays for the About step. Each *Ids array can hold one
  // or more preset values; the legacy single-string fields above (kept
  // populated server-side from arr[0]) are still around for back-compat
  // with admin aggregates + Ivy's workspaceContext.
  const [about, setAbout] = useState({
    goalIds: [], goalOther: '',
    challengeIds: [], challengeOther: '',
    idealClient: '',
    heardFromIds: [], heardFromOther: '', referralName: '',
    stageIds: [],
    // '' | US state code | OUTSIDE_US. With OUTSIDE_US, locationCountry
    // is a COUNTRIES entry or OTHER (then locationCountryOther is typed).
    locationState: '', locationCountry: '', locationCountryOther: '',
  });
  // Once the owner tries to continue the About step, show what's missing
  // next to each question (and keep it live as they fix things).
  const [showAboutErrors, setShowAboutErrors] = useState(false);
  // A save on a required step failed on the server. Only then do we offer
  // "Save & exit" there, so a broken network can never trap anyone.
  const [requiredSaveFailed, setRequiredSaveFailed] = useState(false);
  const [calTimezone, setCalTimezone] = useState(null);

  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);
  const [exitedAt, setExitedAt] = useState(null);

  // Load saved navigational state + existing settings on mount.
  useEffect(() => {
    let live = true;
    Promise.all([
      api.get('/onboarding/state').catch(() => ({ state: null })),
      api.get('/calendar?only=setup').catch(() => ({ cal: null })),
      api.get('/clients?limit=1').catch(() => ({ clients: [] })),
      api.get('/finance/stripe-status').catch(() => null),
      api.get('/website').catch(() => null),
      api.get('/onboarding/profile').catch(() => ({ profile: null, failed: true })),
    ]).then(([stateRes, calRes, clientsRes, stripeRes, webRes, profileRes]) => {
      if (!live) return;
      const st = stateRes?.state;
      if (st) {
        // On a replay, always start at 'welcome' regardless of the saved
        // step (a completed owner's saved step is 'done'). Someone who got
        // past About without the required answers (an older app build did
        // not ask them) resumes on About first.
        const resumeAt = st.currentStep || 'welcome';
        const pastAbout = !REQUIRED_STEPS.has(resumeAt) && resumeAt !== 'done';
        const aboutMissing = !profileRes?.failed
          && Object.keys(validateAbout(aboutFromProfile(profileRes?.profile || null))).length > 0;
        setCurrentStep(isReplay ? 'welcome' : (pastAbout && aboutMissing ? 'about' : resumeAt));
        setCompletedSteps(st.completedSteps || []);
        setSkippedSteps(st.skippedSteps || []);
        if (st.switchFrom) setSwitchFrom(st.switchFrom);
      } else if (isReplay) {
        setCurrentStep('welcome');
      }
      if (stateRes?.businessType) setBusinessType(stateRes.businessType);
      // GET /api/calendar returns { calendar: { settings, services, ... } }.
      // This used to read a nonexistent `cal` key, so resume/replay never
      // pre-filled - and the empty services list could wipe live services
      // via the replace-all PUT on the services step.
      const s = calRes?.calendar?.settings || {};
      if (s.bizName && s.bizName !== 'My business') setBizName(s.bizName);
      if (s.slug)     { setSlug(s.slug); setSlugTouched(true); }
      if (s.tagline)  setTagline(s.tagline);
      if (s.category) setCategory(s.category);
      if (s.brandLogoUrl || s.brandAccentColor) {
        setBranding({ logoUrl: s.brandLogoUrl || '', accent: s.brandAccentColor || '' });
      }
      if (Array.isArray(calRes?.calendar?.services) && calRes.calendar.services.length > 0) {
        setServices(calRes.calendar.services);
      }
      if (s.availability && Object.keys(s.availability).length > 0) {
        setAvailability(s.availability);
      }
      setCalTimezone(s.timezone || null);
      setClientsCount((clientsRes?.clients || []).length);
      setStripeStatus(stripeRes);
      setWebsiteStatus(webRes);
      // Pre-select whatever template the workspace already has (e.g. a
      // returning owner picked one previously) so the picker reflects state.
      if (webRes?.website?.template) setWebsiteTemplate(webRes.website.template);
      const p = profileRes?.profile;
      // Hydrate from the *Ids arrays the server returns. Free-text "Other"
      // answers bring back the Other chip with the text pre-filled.
      if (p) setAbout(aboutFromProfile(p));
      setStateLoaded(true);
    });
    return () => { live = false; };
  }, []);

  // Auto-suggest a slug from the business name until the user types one.
  useEffect(() => {
    if (slugTouched) return;
    setSlug(slugify(bizName));
  }, [bizName, slugTouched]);

  // Backstop debounced save for incidental state changes. The PRIMARY
  // persistence path is the explicit flush inside goNext / skipStep
  // below - that's the path a click on "Let's go" goes through. This
  // effect catches anything else (e.g. a step change that bypassed
  // those helpers). We log errors so they're not invisible: silent
  // failure here was the original "Let's go" bug.
  const saveStateTimer = useRef(null);
  useEffect(() => {
    if (!stateLoaded) return;
    if (saveStateTimer.current) clearTimeout(saveStateTimer.current);
    saveStateTimer.current = setTimeout(() => {
      api.patch('/onboarding/state', {
        currentStep, completedSteps, skippedSteps,
      }).catch((e) => {
        // eslint-disable-next-line no-console
        console.error('[onboarding] auto-save failed (non-blocking):', e);
      });
    }, 400);
    return () => { if (saveStateTimer.current) clearTimeout(saveStateTimer.current); };
  }, [currentStep, completedSteps, skippedSteps, stateLoaded]);

  // Derived step set - depends on business_type chosen at Welcome.
  // useMemo so identity is stable across renders even though the
  // array is computed on the fly.
  const steps = useMemo(() => stepsFor(businessType), [businessType]);
  const stepIdx = steps.findIndex((s) => s.id === currentStep);
  const stepSpec = steps[stepIdx] || steps[0];

  // Advance the wizard. We try to persist the navigational state to
  // the server, but we DO NOT block progress on it - the nav state is
  // metadata for the dashboard checklist; the user being able to move
  // forward is essential. If the PATCH consistently fails (broken
  // schema, etc.) the user still advances and we surface a soft
  // warning so they know to reach out - but they're never trapped.
  const flushAndAdvance = async ({ markCompleted, markSkipped }) => {
    const nextCompleted = markCompleted
      ? Array.from(new Set([...completedSteps, currentStep]))
      : completedSteps.filter((s) => s !== currentStep);
    const nextSkipped = markSkipped
      ? Array.from(new Set([...skippedSteps, currentStep]))
      : skippedSteps.filter((s) => s !== currentStep);
    // Clients imported on the switch step already cover "Add your first
    // client", so the wizard walks past it.
    let nextIdx = stepIdx + 1;
    while (steps[nextIdx]?.id === 'first_client' && nextCompleted.includes('first_client') && clientsCount > 0) nextIdx++;
    const next = steps[nextIdx];
    const nextStepId = next ? next.id : currentStep;

    setBusy(true); setErr(null);

    // Advance the local UI immediately so the user is never trapped
    // by a server-side issue. The save below is best-effort.
    setCompletedSteps(nextCompleted);
    setSkippedSteps(nextSkipped);
    if (next) setCurrentStep(next.id);

    // Fire-and-forget the nav-state save with one retry on transient
    // failure. We log + surface a soft warning if both attempts fail
    // but we do not roll back the UI.
    const body = {
      currentStep: nextStepId,
      completedSteps: nextCompleted,
      skippedSteps: nextSkipped,
      // Carry businessType on every PATCH so a user who picks Products
      // on Welcome AND a returning user whose row still reads 'both'
      // both end up with their selection persisted. The server only
      // writes if the value passes validation, so this is safe.
      businessType,
    };
    try {
      try {
        await api.patch('/onboarding/state', body);
      } catch (firstErr) {
        await new Promise((r) => setTimeout(r, 600));
        await api.patch('/onboarding/state', body);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[onboarding] flushAndAdvance: save failed (advanced anyway):', e);
      setErr("Heads up: your progress couldn't be saved server-side, but you can keep going. If this persists please email hello@joinivy.ai.");
    } finally {
      setBusy(false);
    }
  };

  const goNext = () => flushAndAdvance({ markCompleted: true,  markSkipped: false });

  // Switch step: store the answer right away (whitelisted server-side) so
  // we learn which apps owners move from even if they skip the import.
  const pickSwitchFrom = (id) => {
    setSwitchFrom(id);
    api.patch('/onboarding/state', { switchFrom: id }).catch((e) => {
      // eslint-disable-next-line no-console
      console.error('[onboarding] switchFrom save failed (non-blocking):', e);
    });
  };
  // An import finished inside the hub. Clients count as the first_client
  // step being done (the dashboard checklist counts real clients too).
  const onSwitchImported = (r) => {
    if (!r) return;
    if (r.kind === 'clients') {
      const n = r.summary?.created || 0;
      if (n > 0) {
        setClientsCount((c) => c + n);
        setSwitchImported(`${n} client${n === 1 ? '' : 's'} added. Nobody was emailed.`);
        const nextCompleted = Array.from(new Set([...completedSteps, 'first_client']));
        const nextSkipped = skippedSteps.filter((x) => x !== 'first_client');
        setCompletedSteps(nextCompleted);
        setSkippedSteps(nextSkipped);
        api.patch('/onboarding/state', { completedSteps: nextCompleted, skippedSteps: nextSkipped }).catch(() => {});
      }
    } else if (r.kind === 'bookings' && r.created > 0) {
      setSwitchImported(`${r.created} appointment${r.created === 1 ? '' : 's'} added. Nobody was emailed.`);
    }
  };
  const skipStep = () => {
    // Skipping hours still seeds the booking timezone from the device, so
    // the standard hours the booking page falls back to (and reminders)
    // run in the owner's own time instead of UTC. Best-effort.
    if (currentStep === 'availability' && browserTimeZone() && (!calTimezone || calTimezone === 'UTC')) {
      const tz = browserTimeZone();
      api.patch('/calendar', { timezone: tz }).then(() => setCalTimezone(tz)).catch(() => {});
    }
    return flushAndAdvance({ markCompleted: false, markSkipped: true });
  };
  const goBack = () => {
    const prev = steps[stepIdx - 1];
    if (prev) setCurrentStep(prev.id);
  };

  // "Save & exit" - get them OUT of the wizard, no matter what.
  //
  // Old behavior PATCHed /onboarding/state and then nav'd to /dashboard,
  // but if the user wasn't actually marked onboarded the RoleRouter
  // would bounce them right back to /onboarding - making the button
  // appear broken. And if /onboarding/state itself was 500ing (the
  // exact bug a stuck owner is hitting), the nav still fired but they
  // landed back here.
  //
  // New behavior:
  //   1. Try /onboarding/state - best-effort progress save.
  //   2. Try /onboarding/complete - marks workspaces.onboarded_at so
  //      the dashboard gate lets them through. This endpoint has zero
  //      dependency on onboarding_state, so it works even when the
  //      other endpoint is broken.
  //   3. Set a localStorage escape hatch so even a fully-broken API
  //      lets the SPA reach the dashboard.
  //   4. Always nav to /dashboard.
  const saveAndExit = async () => {
    setBusy(true);
    setErr(null);
    // Best-effort progress save - non-blocking.
    api.patch('/onboarding/state', {
      currentStep, completedSteps, skippedSteps,
    }).catch((e) => {
      // eslint-disable-next-line no-console
      console.error('[onboarding] save-state on exit failed (non-blocking):', e);
    });
    // Mark workspace onboarded so the dashboard gate doesn't bounce.
    // We tolerate failures here too - the localStorage flag below is
    // a final fallback.
    try {
      await api.post('/onboarding/complete');
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[onboarding] complete failed on Save & exit:', e);
    }
    try {
      // SPA-level escape hatch: RoleRouter checks this and lets the
      // user through even if /me reports !onboardedAt. Valid for 24h
      // to handle the case where the user is mid-flow.
      localStorage.setItem('ivy_skip_onboarding_until', String(Date.now() + 24 * 3600_000));
    } catch { /* localStorage may be disabled in private mode */ }
    setExitedAt(Date.now());
    setBusy(false);
    // Plain /dashboard - a ?onboarding=resume param used to ride along
    // here but nothing ever consumed it (the dashboard's "Finish setup"
    // checklist re-surfaces skipped steps on its own).
    nav('/dashboard', { replace: true });
  };

  // "Finish" - marks workspaces.onboarded_at + bounces. Final step CTA.
  // Save the navigational state best-effort (it's just metadata for
  // the dashboard checklist) but DO NOT block on it - the only thing
  // that actually matters is /onboarding/complete flipping onboarded_at.
  const finish = async () => {
    setBusy(true); setErr(null);
    api.patch('/onboarding/state', {
      currentStep: 'done',
      completedSteps: Array.from(new Set([...completedSteps, currentStep, 'done'])),
      skippedSteps,
    }).catch((e) => {
      // eslint-disable-next-line no-console
      console.error('[onboarding] state save on finish failed (non-blocking):', e);
    });
    try {
      await api.post('/onboarding/complete');
      try { localStorage.setItem('ivy_skip_onboarding_until', String(Date.now() + 24 * 3600_000)); } catch {}
      // Plain /dashboard (no ?walkthrough=1). The hard paywall fires
      // first now (funnel intent), and forcing the walkthrough to
      // auto-launch via the URL would render the modal ON TOP of the
      // paywall — blocking the very screen the user is meant to act on.
      // The walkthrough still auto-launches naturally (see AppShell) once
      // the trial starts and isActive flips true.
      nav('/dashboard', { replace: true });
    } catch (e) {
      setErr(prettifyError(e));
      setBusy(false);
    }
  };

  // ─── Per-step save helpers ──────────────────────────────────────────
  // Each writes to its real API + advances the wizard. Saving is
  // idempotent - re-clicking Continue doesn't duplicate work.

  const saveBusiness = async () => {
    setErr(null);
    const name = bizName.trim();
    const cleanSlug = slug.trim().toLowerCase();
    // Name + booking handle are required (they're the booking link).
    if (!name || !cleanSlug) {
      setErr(!name ? 'Add your business name to continue.' : 'Pick a booking page handle to continue.');
      return;
    }
    setBusy(true);
    try {
      const patch = {};
      if (name) patch.bizName = name;
      if (cleanSlug) patch.slug = cleanSlug;
      if (tagline.trim()) patch.tagline = tagline.trim();
      else if (tagline === '') patch.tagline = null;
      if (category) patch.category = category;
      if (Object.keys(patch).length > 0) await api.patch('/calendar', patch);
      setRequiredSaveFailed(false);
      await goNext();
    } catch (e) { setErr(prettifyError(e)); if (isServerTrouble(e)) setRequiredSaveFailed(true); }
    finally { setBusy(false); }
  };

  // "About you" step. The core questions are required: goals, what's
  // draining them, stage, where the business is based and how they heard
  // about Ivy (ideal client stays optional). Continue is never disabled;
  // instead each unanswered question shows a short message right under it
  // so the owner sees exactly what's missing. `after` runs once the save
  // lands: the wizard advances, the Ivy-guided path starts Ivy's chat.
  const saveAbout = async (after = goNext) => {
    setErr(null);
    if (Object.keys(validateAbout(about)).length > 0) {
      // The per-question messages and the summary under the form are
      // computed live from the answers, so they clear as the owner fixes
      // each one.
      setShowAboutErrors(true);
      scrollToFirstError();
      return;
    }
    setBusy(true);
    try {
      await api.patch('/onboarding/profile', aboutPayload(about));
      setRequiredSaveFailed(false);
      await after();
    } catch (e) {
      setErr(prettifyError(e));
      if (isServerTrouble(e)) setRequiredSaveFailed(true);
    }
    finally { setBusy(false); }
  };

  const saveServices = async () => {
    // Nothing added: same as "Skip for now", so the dashboard checklist
    // keeps "Add at least one service" open instead of the step reading
    // as done.
    if (!Array.isArray(services) || services.length === 0) return skipStep();
    setBusy(true); setErr(null);
    try {
      // PUT /calendar/services is replace-all ("anything not in the list
      // is deleted"). Never send an empty list from the wizard - a replay
      // or a failed pre-load would otherwise wipe the owner's live
      // services. With nothing to save, just advance.
      if (Array.isArray(services) && services.length > 0) {
        await api.put('/calendar/services', { services });
      }
      await goNext();
    } catch (e) { setErr(prettifyError(e)); }
    finally { setBusy(false); }
  };

  // First-product step (product / both flows). Idempotent - if the
  // owner already created the product (productCreated=true), skip the
  // POST so re-clicking Next doesn't add a duplicate row. Allows
  // skipping when the form is empty (matches the Services step's
  // "I'll add later" affordance).
  const saveFirstProduct = async () => {
    setBusy(true); setErr(null);
    try {
      const name = (productDraft.name || '').trim();
      const priceCents = Math.round(Number(productDraft.price || 0) * 100);
      if (!productCreated && name) {
        if (!Number.isFinite(priceCents) || priceCents < 0) {
          setBusy(false); setErr('Price must be a non-negative number'); return;
        }
        await api.post('/products', {
          name,
          price: priceCents / 100,
          description: productDraft.description || null,
          active: true,
        });
        setProductCreated(true);
      }
      await goNext();
    } catch (e) { setErr(prettifyError(e)); }
    finally { setBusy(false); }
  };

  const saveAvailability = async () => {
    const anyDay = Object.values(availability || {}).some((v) => Array.isArray(v) && v.length > 0);
    if (!anyDay) {
      setErr('Pick at least one day, or tap Skip for now.');
      return;
    }
    setBusy(true); setErr(null);
    try {
      await api.patch('/calendar', {
        availability,
        // Seed the booking timezone from the browser (same as the
        // Ivy-guided setup). Without this the workspace defaults to UTC
        // and reminders / same-day cutoffs / calendar invites run hours
        // off for every owner who picked the manual path.
        ...(browserTimeZone() ? { timezone: browserTimeZone() } : {}),
      });
      await goNext();
    } catch (e) { setErr(prettifyError(e)); }
    finally { setBusy(false); }
  };

  const saveBranding = async () => {
    setBusy(true); setErr(null);
    try {
      const patch = {};
      if (branding.logoUrl !== undefined) patch.brandLogoUrl = branding.logoUrl || null;
      if (branding.accent !== undefined)  patch.brandAccentColor = branding.accent || null;
      if (Object.keys(patch).length > 0) await api.patch('/calendar', patch);
      await goNext();
    } catch (e) { setErr(prettifyError(e)); }
    finally { setBusy(false); }
  };

  // Saving the website step persists the template choice; sections and
  // pages are filled in by the website system on first publish. Picking
  // nothing is fine - the step is optional, so we just advance.
  const saveWebsite = async () => {
    setBusy(true); setErr(null);
    try {
      if (websiteTemplate) await api.put('/website', { template: websiteTemplate });
      await goNext();
    } catch (e) { setErr(prettifyError(e)); }
    finally { setBusy(false); }
  };

  const saveFirstClient = async () => {
    setBusy(true); setErr(null);
    try {
      const name = clientDraft.name.trim();
      const email = clientDraft.email.trim();
      if (!name || !email) {
        setErr('Add the client\'s name + email, or skip for now.');
        setBusy(false); return;
      }
      await api.post('/clients', { name, email, phone: clientDraft.phone || null, stage: 'active' });
      setClientsCount((n) => n + 1);
      setClientDraft({ name: '', email: '', phone: '' });
      await goNext();
    } catch (e) { setErr(prettifyError(e)); }
    finally { setBusy(false); }
  };

  // "Your business is ready" step: the drafts were made on mount; continuing
  // records that the owner saw them so the dashboard never re-shows the cards.
  const saveReady = async () => {
    setBusy(true); setErr(null);
    try {
      await api.post('/onboarding/first-win', { action: 'seen' }).catch(() => {});
      await goNext();
    } finally { setBusy(false); }
  };

  // ─── Render ─────────────────────────────────────────────────────────

  // What's still missing on the About step, once the owner has tried to
  // continue (live, so each message clears as it's answered).
  const aboutErrors = showAboutErrors ? validateAbout(about) : {};
  // Every required About answer is in (gates "Save & exit", see REQUIRED_STEPS).
  const aboutComplete = Object.keys(validateAbout(about)).length === 0;

  if (!stateLoaded) {
    return (
      <Shell tweaks={tweaks}>
        <div style={{ textAlign: 'center', padding: 40, color: 'var(--muted)', fontSize: 13 }}>
          Loading your setup…
        </div>
      </Shell>
    );
  }

  // "Let Ivy set me up" path: Ivy runs the setup conversationally and lands the
  // coach on their live booking link. She calls /onboarding/complete herself,
  // so onDone just navigates to the dashboard.
  // The Ivy-guided path asks the same required About questions first (it
  // used to skip them), unless they're already answered.
  if (ivyMode && !ivyAboutDone) {
    const startIvy = async () => {
      const nextCompleted = Array.from(new Set([...completedSteps, 'about']));
      setCompletedSteps(nextCompleted);
      api.patch('/onboarding/state', { completedSteps: nextCompleted, businessType }).catch(() => {});
      setIvyAboutDone(true);
    };
    return (
      <Shell tweaks={tweaks}>
        <div className="card" style={{
          padding: 'clamp(18px, 5vw, 32px) clamp(14px, 5vw, 36px)', marginTop: 18,
          display: 'flex', flexDirection: 'column', gap: 18,
        }}>
          <AboutStep about={about} setAbout={setAbout}
            errors={aboutErrors}
            subtitle="A few quick questions first, then Ivy sets up the rest with you."/>
          <MissingSummary errors={aboutErrors}/>
          {err && <ErrorBox>{err}</ErrorBox>}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button onClick={() => { setErr(null); setIvyMode(false); }} className="btn btn-ghost" disabled={busy}>
              <Icons.ArrowLeft size={13}/> Back
            </button>
            <div style={{ flex: 1 }}/>
            <button onClick={() => saveAbout(startIvy)} className="btn btn-primary" disabled={busy}>
              {busy ? 'Saving…' : 'Continue'}
              {!busy && <Icons.Arrow size={13} sw={1.8}/>}
            </button>
          </div>
        </div>
      </Shell>
    );
  }

  if (ivyMode) {
    return (
      <Shell tweaks={tweaks}>
        <div className="card" style={{ padding: '28px 30px', marginTop: 18 }}>
          <IvyGuidedSetup
            user={user}
            onExit={() => setIvyMode(false)}
            onDone={() => nav('/dashboard', { replace: true })}
          />
        </div>
      </Shell>
    );
  }

  return (
    <Shell tweaks={tweaks}>
      <StripeBounceBanner search={location.search} nav={nav}/>
      <ProgressRow steps={steps} currentStep={currentStep} completed={completedSteps} skipped={skippedSteps}
        onJump={(id) => {
          // Allow jumping to any step that's already been visited
          // (completed OR skipped OR ≤ currentIdx). Future steps stay
          // gated until the owner gets there normally.
          const targetIdx = steps.findIndex((s) => s.id === id);
          const visited = completedSteps.includes(id) || skippedSteps.includes(id) || targetIdx <= stepIdx;
          if (visited) setCurrentStep(id);
        }}/>

      <div className="card" style={{
        // clamp: 36px of side padding on desktop, but only ~14px on a
        // 375px phone - fixed 36px ate a third of the usable width and
        // was the root cause of the availability/service rows clipping.
        padding: 'clamp(18px, 5vw, 32px) clamp(14px, 5vw, 36px)', marginTop: 18,
        display: 'flex', flexDirection: 'column', gap: 18,
      }}>
        {currentStep === 'welcome'      && (
          <>
            {/* A client who created a business account by mistake lands
                here first. Give them the way out before any questions. */}
            <NotABusiness/>
            {/* Primary path for coaches: let Ivy do the setup. */}
            <button type="button" onClick={() => {
              setErr(null);
              // Already answered (resume / replay)? Go straight to Ivy.
              if (Object.keys(validateAbout(about)).length === 0) setIvyAboutDone(true);
              setIvyMode(true);
            }}
              className="btn btn-primary"
              style={{ width: '100%', justifyContent: 'center', gap: 9, padding: '14px 18px', fontSize: 15.5 }}>
              <Icons.Spark size={17} sw={2}/> Let Ivy set me up
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, color: 'var(--muted)', fontSize: 12, margin: '2px 0' }}>
              <div style={{ flex: 1, height: 1, background: 'var(--border)' }}/> or set it up yourself <div style={{ flex: 1, height: 1, background: 'var(--border)' }}/>
            </div>
            <WelcomeStep user={user}
              businessType={businessType} setBusinessType={setBusinessType}/>
          </>
        )}
        {currentStep === 'business'     && <BusinessStep
          bizName={bizName} setBizName={setBizName}
          slug={slug} setSlug={setSlug} setSlugTouched={setSlugTouched}
          tagline={tagline} setTagline={setTagline}
          category={category} setCategory={setCategory}/>}
        {currentStep === 'about'        && <AboutStep about={about} setAbout={setAbout}
          errors={aboutErrors}/>}
        {currentStep === 'services'     && <ServicesStep
          services={services} setServices={setServices}
          draft={draft} setDraft={setDraft} category={category}/>}
        {currentStep === 'first_product' && <FirstProductStep
          productDraft={productDraft} setProductDraft={setProductDraft}
          productCreated={productCreated} setProductCreated={setProductCreated}/>}
        {currentStep === 'availability' && <AvailabilityStep
          availability={availability} setAvailability={setAvailability}/>}
        {currentStep === 'switch'       && <SwitchStep
          switchFrom={switchFrom} onPick={pickSwitchFrom}
          imported={switchImported} onImported={onSwitchImported}
          onJustStarting={() => goNext()}/>}
        {currentStep === 'payments'     && <PaymentsStep stripeStatus={stripeStatus} setStripeStatus={setStripeStatus}/>}
        {currentStep === 'branding'     && <BrandingStep branding={branding} setBranding={setBranding}/>}
        {currentStep === 'first_client' && <FirstClientStep clientDraft={clientDraft} setClientDraft={setClientDraft}
          clientsCount={clientsCount}/>}
        {currentStep === 'website'      && <WebsiteStep websiteStatus={websiteStatus} websiteTemplate={websiteTemplate} setWebsiteTemplate={setWebsiteTemplate}/>}
        {currentStep === 'impact'       && <ImpactStep about={about} businessType={businessType}/>}
        {currentStep === 'ready'        && <ReadyStep/>}
        {currentStep === 'done'         && <DoneStep skippedCount={skippedSteps.length}
          trialEndsAt={ctx?.subscription?.trialEndsAt || null}/>}

        {currentStep === 'about' && <MissingSummary errors={aboutErrors}/>}
        {err && <ErrorBox>{err}</ErrorBox>}

        {/* flexWrap: on optional steps this row holds FOUR buttons
            (Back | Skip | Save & exit | Save & continue) ≈ 484px - at
            390px the no-wrap row stretched the layout viewport and
            clipped the primary CTA off-screen. Wrapping keeps every
            button tappable on a phone. */}
        <div className="onb-actions" style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
          {stepIdx > 0 && stepIdx < steps.length - 1 && (
            <button onClick={goBack} className="btn btn-ghost" disabled={busy}>
              <Icons.ArrowLeft size={13}/> Back
            </button>
          )}
          <div style={{ flex: 1 }}/>
          {stepSpec.optional && currentStep !== 'done' && (
            <button onClick={skipStep} className="btn btn-ghost" disabled={busy}
              style={{ color: 'var(--muted)' }}>
              Skip for now
            </button>
          )}
          {currentStep !== 'done' && currentStep !== 'tour'
            && ((!REQUIRED_STEPS.has(currentStep) && aboutComplete) || requiredSaveFailed) && (
            <button onClick={saveAndExit} className="btn btn-outline" disabled={busy}
              style={{ color: 'var(--muted)' }}>
              Save & exit
            </button>
          )}
          <PrimaryCTA
            currentStep={currentStep}
            busy={busy}
            onContinue={() => {
              if (currentStep === 'welcome')      return goNext();
              if (currentStep === 'business')     return saveBusiness();
              if (currentStep === 'about')        return saveAbout(goNext);
              if (currentStep === 'services')     return saveServices();
              if (currentStep === 'first_product') return saveFirstProduct();
              if (currentStep === 'availability') return saveAvailability();
              if (currentStep === 'switch')       return goNext();
              if (currentStep === 'payments')     return goNext();
              if (currentStep === 'branding')     return saveBranding();
              if (currentStep === 'first_client') return saveFirstClient();
              if (currentStep === 'website')      return saveWebsite();
              if (currentStep === 'impact')       return goNext();
              if (currentStep === 'ready')        return saveReady();
              if (currentStep === 'tour')         return goNext();
              if (currentStep === 'done')         return finish();
            }}/>
        </div>
      </div>
    </Shell>
  );
}

// ─── Step components ──────────────────────────────────────────────────

function WelcomeStep({ user, businessType, setBusinessType }) {
  const name = (user?.name || '').split(/\s+/)[0] || 'there';
  const options = [
    { id: 'service', label: 'Services', sub: 'Appointments, sessions, classes.' },
    { id: 'product', label: 'Products', sub: 'Physical goods, retail, makers.' },
    { id: 'both',    label: 'Both',     sub: 'Services AND products.' },
  ];
  return (
    <div style={{ textAlign: 'center', padding: '14px 0' }}>
      <div style={{
        width: 56, height: 56, borderRadius: 18, margin: '0 auto 18px',
        background: 'var(--accent-soft)', color: 'var(--accent)',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      }}><Icons.Spark size={26} sw={1.7}/></div>
      <h1 style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 30, fontWeight: 600, margin: '0 0 8px' }}>
        Welcome, {name}.
      </h1>
      <p style={{ color: 'var(--muted)', fontSize: 14.5, lineHeight: 1.6, maxWidth: 520, margin: '0 auto 22px' }}>
        Let's set up Ivy for your business. First - what do you sell?
        We'll tailor the next steps based on your answer.
      </p>

      <div style={{
        display: 'grid', gap: 10, maxWidth: 520, margin: '0 auto',
        // auto-fit so the three what-do-you-sell cards stack on a phone
        // instead of crushing to ~80px columns with 4-line sub-labels.
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))',
      }}>
        {options.map((o) => {
          const active = businessType === o.id;
          return (
            <button key={o.id} type="button" onClick={() => setBusinessType(o.id)}
              style={{
                textAlign: 'left', padding: '14px 14px', borderRadius: 12,
                border: '1px solid ' + (active ? 'var(--accent)' : 'var(--border-strong)'),
                background: active ? 'var(--accent-soft)' : 'var(--surface)',
                color: active ? 'var(--accent)' : 'var(--fg)',
                cursor: 'pointer',
              }}>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>{o.label}</div>
              <div style={{ fontSize: 12, color: active ? 'var(--accent)' : 'var(--muted)', lineHeight: 1.5 }}>
                {o.sub}
              </div>
            </button>
          );
        })}
      </div>
      <p style={{ color: 'var(--muted)', fontSize: 12.5, marginTop: 18, maxWidth: 460, margin: '18px auto 0' }}>
        Don't worry - you can change this later in your account settings.
        <strong> Auto-saves at every step.</strong>
      </p>
    </div>
  );
}

function FirstProductStep({ productDraft, setProductDraft, productCreated }) {
  return (
    <>
      <StepHeader title="Add your first product"
        subtitle="The thing you sell. You can add the full catalog later in Money → Products."/>
      <Field label="Product name" required>
        <input className="input" value={productDraft.name}
          onChange={(e) => setProductDraft({ ...productDraft, name: e.target.value })}
          placeholder="e.g. Vanilla Soy Candle (8oz)" autoFocus
          style={inputStyle}/>
      </Field>
      <Field label="Price" hint="In whole dollars, e.g. 24.00">
        <div style={{
          display: 'flex', alignItems: 'center',
          border: '1px solid var(--border-strong)', borderRadius: 10, background: 'var(--surface)',
          overflow: 'hidden',
        }}>
          <span style={{ padding: '10px 12px', background: 'var(--surface-2)', color: 'var(--muted)', fontSize: 14 }}>$</span>
          <input type="number" min="0" step="0.01" value={productDraft.price}
            onChange={(e) => setProductDraft({ ...productDraft, price: e.target.value })}
            placeholder="24.00"
            style={{ flex: 1, padding: '10px 12px', background: 'transparent', border: 0, outline: 'none', color: 'var(--fg)', fontSize: 14 }}/>
        </div>
      </Field>
      <Field label="Short description (optional)">
        <input className="input" value={productDraft.description}
          onChange={(e) => setProductDraft({ ...productDraft, description: e.target.value.slice(0, 280) })}
          placeholder="One line shoppers will see on your store page."
          style={inputStyle}/>
      </Field>
      {productCreated && (
        <div style={{ fontSize: 12, color: 'var(--ok)' }}>
          ✓ Product saved. You can edit or add more in Money → Products anytime.
        </div>
      )}
    </>
  );
}

function BusinessStep({ bizName, setBizName, slug, setSlug, setSlugTouched, tagline, setTagline, category, setCategory }) {
  return (
    <>
      <StepHeader title="What's your business?"
        subtitle="The basics - clients see this on your booking page and in any reviews."/>
      <Field label="Business name" required>
        <input className="input" value={bizName} onChange={(e) => setBizName(e.target.value)}
          placeholder="e.g. Maya's Massage Studio" autoFocus
          style={inputStyle}/>
      </Field>
      <Field label="Booking page handle" required
        hint={`Your public link will be ${publicOrigin()}/book/${slug || 'your-handle'}`}>
        <div style={{
          display: 'flex', alignItems: 'center',
          border: '1px solid var(--border-strong)', borderRadius: 10, background: 'var(--surface)',
          overflow: 'hidden',
        }}>
          <span style={{ padding: '10px 12px', background: 'var(--surface-2)', color: 'var(--muted)', fontSize: 13 }}>
            /book/
          </span>
          <input value={slug}
            onChange={(e) => { setSlug(slugify(e.target.value)); setSlugTouched(true); }}
            placeholder="your-handle"
            style={{ flex: 1, padding: '10px 12px', background: 'transparent', border: 0, outline: 'none', color: 'var(--fg)', fontSize: 14 }}/>
        </div>
      </Field>
      <Field label="Tagline (optional)" hint="One line. Shown under your business name on the booking page.">
        <input className="input" value={tagline} onChange={(e) => setTagline(e.target.value.slice(0, 140))}
          placeholder="Massage therapy in downtown Austin" maxLength={140}
          style={inputStyle}/>
      </Field>
      <Field label="Category (optional)" hint="Helps clients find you in our discovery directory.">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <button type="button" onClick={() => setCategory(null)}
            className={`btn ${!category ? 'btn-primary' : 'btn-outline'}`}
            style={{ padding: '5px 11px', fontSize: 12 }}>None</button>
          {CATEGORIES.map((c) => (
            <button key={c.id} type="button" onClick={() => setCategory(c.id)}
              className={`btn ${category === c.id ? 'btn-primary' : 'btn-outline'}`}
              style={{ padding: '5px 11px', fontSize: 12 }}>
              {c.label}
            </button>
          ))}
        </div>
      </Field>
    </>
  );
}

function ServicesStep({ services, setServices, draft, setDraft, category }) {
  const pack = SERVICE_PACKS[category] || null;

  const addService = () => {
    if (!draft.name.trim()) return;
    const price = Number(draft.price) || 0;
    setServices((p) => [...p, {
      id: 'tmp_' + Date.now(),
      name: draft.name.trim(),
      durationMinutes: Math.max(15, Number(draft.durationMinutes) || 60),
      price,
      visibility: 'public',
    }]);
    setDraft({ name: '', durationMinutes: 60, price: '' });
  };
  const removeService = (id) => setServices((p) => p.filter((s) => s.id !== id));
  const applyPack = () => {
    if (!pack) return;
    setServices(pack.map((s, i) => ({
      id: 'pk_' + i,
      name: s.name,
      durationMinutes: s.durationMinutes,
      price: s.price,
      visibility: 'public',
    })));
  };

  return (
    <>
      <StepHeader title="What do you offer?"
        subtitle="Add one to three services to start. You can refine pricing + duration later from the Calendar tab."/>

      {services.length === 0 && pack && (
        <div style={{
          padding: 12, borderRadius: 10, background: 'var(--surface-2)',
          border: '1px solid var(--border)', display: 'flex',
          alignItems: 'center', gap: 12,
        }}>
          <div style={{ flex: 1, fontSize: 12.5, color: 'var(--muted)' }}>
            We've got a starter pack for {category} - load it as a starting point?
          </div>
          <button onClick={applyPack} className="btn btn-outline" style={{ fontSize: 12, padding: '5px 11px' }}>
            Load starter pack
          </button>
        </div>
      )}

      {services.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {services.map((s) => (
            <div key={s.id} style={{
              display: 'flex', alignItems: 'center', gap: 10,
              padding: '8px 12px', borderRadius: 8,
              background: 'var(--surface-2)', border: '1px solid var(--border)',
            }}>
              <div style={{ flex: 1, fontSize: 13.5, fontWeight: 550 }}>{s.name}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>{s.durationMinutes}m · ${Number(s.price).toFixed(0)}</div>
              <button onClick={() => removeService(s.id)} className="btn btn-ghost"
                style={{ padding: 4, color: 'var(--danger)' }} aria-label="Remove">
                <Icons.X size={12}/>
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{
        padding: 14, borderRadius: 10, border: '1px dashed var(--border-strong)',
        display: 'flex', flexDirection: 'column', gap: 8,
      }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
          Add a service
        </div>
        {/* Flex-wrap layout with a label attached to each field: on a
            phone the name input takes its own row and duration/price/Add
            wrap beneath, so nothing crushes (the old fixed 4-col grid
            squeezed the number inputs to ~45px on 375px screens). Labels
            stay glued to their inputs whichever way the row wraps. */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
          <label style={{ flex: '1 1 200px', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={fieldLabelStyle}>Service name</span>
            <input className="input" value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder="e.g. 60-min consultation" style={inputStyle}/>
          </label>
          <label style={{ flex: '1 1 100px', maxWidth: 150, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={fieldLabelStyle}>Duration (min)</span>
            <input className="input" type="number" min={15} step={15} value={draft.durationMinutes}
              onChange={(e) => setDraft({ ...draft, durationMinutes: Number(e.target.value) })}
              placeholder="60" aria-label="Duration in minutes" style={inputStyle}/>
          </label>
          <label style={{ flex: '1 1 100px', maxWidth: 150, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={fieldLabelStyle}>Price ($)</span>
            <input className="input" type="number" min={0} step="0.01" value={draft.price}
              onChange={(e) => setDraft({ ...draft, price: e.target.value })}
              placeholder="0.00" aria-label="Price in dollars" style={inputStyle}/>
          </label>
          <button onClick={addService} className="btn btn-primary" disabled={!draft.name.trim()}
            style={{ padding: '0 16px', fontSize: 13, minHeight: 42, flex: '0 0 auto' }}>
            Add
          </button>
        </div>
      </div>
    </>
  );
}

// 30-min slot options across a working day (6 AM – 11 PM). Stored as
// minutes-since-midnight so the existing API shape is unchanged.
const TIME_SLOTS = (() => {
  const out = [];
  for (let m = 6 * 60; m <= 23 * 60; m += 30) out.push(m);
  return out;
})();

function fmtTime(m) {
  const h24 = Math.floor(m / 60);
  const mm = m % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 === 0 ? 12 : (h24 > 12 ? h24 - 12 : h24);
  return `${h12}:${String(mm).padStart(2, '0')} ${period}`;
}

function AvailabilityStep({ availability, setAvailability }) {
  const toggleDay = (idx) => {
    setAvailability((prev) => {
      const has = (prev[idx] || []).length > 0;
      const next = { ...prev };
      if (has) delete next[idx];
      else next[idx] = [{ start: 540, end: 1020 }];
      return next;
    });
  };
  const updateWindow = (idx, field, val) => {
    setAvailability((prev) => {
      const cur = prev[idx]?.[0] || { start: 540, end: 1020 };
      let { start, end } = cur;
      if (field === 'start') start = val;
      if (field === 'end') end = val;
      // Auto-fix invalid ranges so a bad pick can't get persisted -
      // if the user picks a start after the end, push end forward an hour;
      // if end before start, pull start back.
      if (start >= end) {
        if (field === 'start') end = Math.min(start + 60, 23 * 60 + 30);
        else                   start = Math.max(end - 60, 6 * 60);
      }
      return { ...prev, [idx]: [{ start, end }] };
    });
  };

  // Quick-set presets - one tap to fill weekdays / every day / weekends.
  const applyPreset = (kind) => {
    const win = { start: 540, end: 1020 }; // 9–5
    if (kind === 'weekdays') {
      setAvailability({ 1: [win], 2: [win], 3: [win], 4: [win], 5: [win] });
    } else if (kind === 'all') {
      setAvailability({ 0: [win], 1: [win], 2: [win], 3: [win], 4: [win], 5: [win], 6: [win] });
    } else if (kind === 'weekends') {
      setAvailability({ 0: [win], 6: [win] });
    } else if (kind === 'clear') {
      setAvailability({});
    }
  };

  // Spread the currently-shown windows to other enabled days. Saves the
  // user from setting "10am to 6pm" five times if they want the same hours.
  const copyToAllEnabled = (sourceIdx) => {
    setAvailability((prev) => {
      const src = prev[sourceIdx]?.[0];
      if (!src) return prev;
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        if (Number(k) !== sourceIdx) next[k] = [{ ...src }];
      }
      return next;
    });
  };

  const anyEnabled = WEEKDAYS.some((d) => (availability[d.idx] || []).length > 0);
  const enabledCount = WEEKDAYS.filter((d) => (availability[d.idx] || []).length > 0).length;

  return (
    <>
      <StepHeader title="When are you available?"
        subtitle={`Pick the days you take bookings and your working window.${browserTimeZone() ? ` Times are in ${tzDisplay(browserTimeZone()) || browserTimeZone().replace(/_/g, ' ')}, the time zone your device is set to.` : ''} You can override individual days from Calendar → Availability later.`}/>

      {/* Quick-set presets */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        padding: '12px 14px', borderRadius: 10,
        background: 'var(--surface-2)', border: '1px solid var(--border)',
        marginBottom: 12,
      }}>
        <span style={{ fontSize: 12.5, color: 'var(--muted)', fontWeight: 500, marginRight: 4 }}>
          Quick set
        </span>
        <PresetChip label="Weekdays 9 to 5"  onClick={() => applyPreset('weekdays')}/>
        <PresetChip label="Every day 9 to 5" onClick={() => applyPreset('all')}/>
        <PresetChip label="Weekends only" onClick={() => applyPreset('weekends')}/>
        {anyEnabled && (
          <PresetChip label="Clear" onClick={() => applyPreset('clear')} tone="ghost"/>
        )}
      </div>

      {/* Per-day rows */}
      <div style={{
        display: 'flex', flexDirection: 'column', gap: 4,
        border: '1px solid var(--border)', borderRadius: 12, overflow: 'hidden',
      }}>
        {WEEKDAYS.map((d, idx) => {
          const win = availability[d.idx]?.[0];
          const on = !!win;
          const last = idx === WEEKDAYS.length - 1;
          return (
            <div key={d.idx} style={{
              display: 'flex', alignItems: 'center', flexWrap: 'wrap',
              gap: 12, padding: '12px 14px', minHeight: 56,
              background: on ? 'var(--surface)' : 'var(--surface-2)',
              borderBottom: last ? 'none' : '1px solid var(--border)',
              transition: 'background 120ms ease',
            }}>
              <label style={{
                display: 'inline-flex', alignItems: 'center', gap: 10,
                fontSize: 14, fontWeight: on ? 600 : 500,
                color: on ? 'var(--fg)' : 'var(--fg-2)',
                minWidth: 110, cursor: 'pointer', flex: '0 0 auto',
              }}>
                <input type="checkbox" checked={on} onChange={() => toggleDay(d.idx)}
                  style={{ accentColor: 'var(--accent)', width: 18, height: 18, cursor: 'pointer' }}/>
                {d.long}
              </label>
              {on ? (
                /* Own flex-wrap group: on a phone the whole time row wraps
                   BELOW the day label instead of clipping off the right
                   edge (the old single-row flex needed ~350px it never had
                   on a 375px screen). */
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
                  flex: '1 1 240px', minWidth: 0, justifyContent: 'flex-start',
                }}>
                  <TimeSelect value={win.start} onChange={(v) => updateWindow(d.idx, 'start', v)}/>
                  <span style={{ color: 'var(--muted)', fontSize: 13 }}>to</span>
                  <TimeSelect value={win.end} onChange={(v) => updateWindow(d.idx, 'end', v)} min={win.start}/>
                  {enabledCount > 1 && (
                    <button onClick={() => copyToAllEnabled(d.idx)}
                      title={`Copy ${d.long}'s hours to every selected day`}
                      style={{
                        marginLeft: 'auto', padding: '8px 10px', borderRadius: 6,
                        background: 'transparent', color: 'var(--muted)',
                        border: '1px solid var(--border)', fontSize: 11.5, cursor: 'pointer',
                      }}>
                      Copy to all
                    </button>
                  )}
                </div>
              ) : (
                <span style={{ fontSize: 13, color: 'var(--muted-2)', fontStyle: 'italic' }}>Closed</span>
              )}
            </div>
          );
        })}
      </div>

      {/* Helpful footer summary so the user knows what'll be saved. */}
      <div style={{ marginTop: 12, fontSize: 12.5, color: 'var(--muted)' }}>
        {enabledCount === 0
          ? "You haven't picked any days yet. Pick at least one before continuing."
          : `${enabledCount} day${enabledCount === 1 ? '' : 's'} a week. You can override individual days from Calendar → Availability anytime.`}
      </div>
    </>
  );
}

// Compact pill-shaped quick-set button.
// iPhone app: start the card processor connection. The server hands back
// the address (it needs the app's sign-in to do so), then the phone's
// browser opens it.
function ConnectFromPhoneButton() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api.get('/finance/stripe-oauth-init?mode=json&from=app');
      if (!r?.url) throw new Error('No connection link came back');
      openInSystemBrowser(r.url);
    } catch (e) {
      setErr(e.message || 'Could not start the connection. Please try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn btn-primary" onClick={go} disabled={busy} style={{ alignSelf: 'flex-start' }}>
        <Icons.Spark size={13} sw={1.8}/> {busy ? 'Opening…' : 'Connect Stripe'}
      </button>
      {err && <div role="alert" style={{ fontSize: 12.5, color: 'var(--danger)' }}>{err}</div>}
    </>
  );
}

function PresetChip({ label, onClick, tone = 'normal' }) {
  return (
    <button onClick={onClick} type="button" style={{
      padding: '6px 12px', borderRadius: 99, fontSize: 12.5, fontWeight: 500,
      cursor: 'pointer',
      background: tone === 'ghost' ? 'transparent' : 'var(--surface)',
      color: tone === 'ghost' ? 'var(--muted)' : 'var(--fg)',
      border: '1px solid var(--border)',
    }}>{label}</button>
  );
}

// Custom dark-themed time picker built on <select>. Avoids the native
// <input type="time"> control which renders white in dark mode, sizes
// inconsistently across browsers, and clips the AM/PM suffix at
// narrow widths.
function TimeSelect({ value, onChange, min = -Infinity }) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      style={{
        padding: '8px 28px 8px 12px',
        background: 'var(--surface-2)',
        color: 'var(--fg)',
        border: '1px solid var(--border)',
        borderRadius: 8,
        fontSize: 13, fontVariantNumeric: 'tabular-nums',
        appearance: 'none',
        // Inline chevron so the dropdown indicator matches our theme
        backgroundImage: 'url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%2385827B\' stroke-width=\'1.8\'><path d=\'M6 9l6 6 6-6\'/></svg>")',
        backgroundRepeat: 'no-repeat',
        backgroundPosition: 'right 8px center',
        backgroundSize: '14px',
        cursor: 'pointer',
        minWidth: 108,
      }}>
      {TIME_SLOTS.map((m) => (
        <option key={m} value={m} disabled={m <= min}>{fmtTime(m)}</option>
      ))}
    </select>
  );
}

function PaymentsStep({ stripeStatus }) {
  const connected = !!stripeStatus?.connected;
  const pending = !!stripeStatus?.pending;
  return (
    <>
      <StepHeader title="Take payments (optional)"
        subtitle="Connect Stripe to take cards on your booking page + auto-charge deposits, tips, no-show fees. Skip if you're collecting in person for now."/>
      <div className="card" style={{
        padding: 18, display: 'flex', flexDirection: 'column', gap: 12,
        background: connected ? 'color-mix(in srgb, var(--ok) 8%, transparent)' : 'var(--surface-2)',
        border: '1px solid ' + (connected ? 'color-mix(in srgb, var(--ok) 30%, transparent)' : 'var(--border)'),
      }}>
        {connected ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icons.Check size={16} sw={2.4} stroke="var(--ok)"/>
              <strong style={{ fontSize: 14 }}>Stripe connected</strong>
              {stripeStatus?.accountLabel && (
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>· {stripeStatus.accountLabel}</span>
              )}
            </div>
            {pending && (
              <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>
                Stripe is still verifying. You can keep setting up Ivy; charges work as soon as verification finishes.
              </div>
            )}
          </>
        ) : (
          <>
            <div style={{ fontSize: 14 }}>
              Stripe handles the cards. Connect once - funds settle to your own bank account.
            </div>
            {isNative() ? (
              // Phone: a bare /api link points into the app bundle and could
              // not carry the app's sign-in anyway. Ask the server for the
              // connection address, then open it in the browser (the same
              // way Money > Payment settings does it).
              <ConnectFromPhoneButton/>
            ) : (
              <a href={apiUrl('/finance/stripe-oauth-init?from=onboarding')} className="btn btn-primary"
                style={{ alignSelf: 'flex-start' }}>
                <Icons.Spark size={13} sw={1.8}/> Connect Stripe
              </a>
            )}
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              Takes ~3 minutes. We never see your bank info - it goes direct to Stripe.
            </div>
          </>
        )}
      </div>
    </>
  );
}

function BrandingStep({ branding, setBranding }) {
  const [uploading, setUploading] = useState(false);
  const [upErr, setUpErr] = useState(null);

  // Same blob-client-upload path the Account → Branding card uses.
  const onPickLogo = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { setUpErr('Logo must be under 10 MB'); return; }
    setUploading(true); setUpErr(null);
    try {
      const { uploadFile: upload } = await import('../../lib/blobUpload.js');
      const { prepareLogoFile } = await import('../../lib/logoFile.js');
      const logo = await prepareLogoFile(file);
      const result = await upload(logo.name, logo, {
        access: 'public',
        handleUploadUrl: '/api/account/branding-logo-token',
        contentType: logo.type,
      });
      setBranding({ ...branding, logoUrl: result.url });
    } catch (ex) {
      setUpErr(ex?.message || 'Upload failed');
    } finally {
      setUploading(false);
    }
  };
  const removeLogo = () => setBranding({ ...branding, logoUrl: '' });

  return (
    <>
      <StepHeader title="Make it yours"
        subtitle="Logo + an accent color so your booking page, invoices, and emails feel branded. Both optional - defaults look great too."/>

      <Field label="Logo (optional)" hint="PNG, JPG, WebP, or SVG. Up to 10 MB.">
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div style={{
            width: 72, height: 72, borderRadius: 12, flexShrink: 0,
            background: 'var(--surface-2)', border: '1px solid var(--border)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            overflow: 'hidden',
          }}>
            {branding.logoUrl
              ? <img src={branding.logoUrl} alt="Logo preview" style={{ maxWidth: '85%', maxHeight: '85%', objectFit: 'contain' }}/>
              : <Icons.Image size={26} stroke="var(--muted)"/>}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <label className="btn btn-outline" style={{ cursor: uploading ? 'wait' : 'pointer', fontSize: 12 }}>
              <Icons.Paperclip size={12}/>
              {uploading ? 'Uploading…' : (branding.logoUrl ? 'Replace' : 'Upload from your device')}
              <input type="file" accept="image/*" onChange={onPickLogo}
                disabled={uploading} style={{ display: 'none' }}/>
            </label>
            {branding.logoUrl && !uploading && (
              <button type="button" className="btn btn-ghost"
                onClick={removeLogo}
                style={{ color: 'var(--danger)', fontSize: 12 }}>
                Remove
              </button>
            )}
          </div>
        </div>
        {upErr && (
          <div style={{ marginTop: 8, fontSize: 12, color: 'var(--danger)' }}>{upErr}</div>
        )}
      </Field>

      <Field label="Accent color">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <input type="color" value={branding.accent || '#8E826A'}
            onChange={(e) => setBranding({ ...branding, accent: e.target.value })}
            style={{ width: 50, height: 38, padding: 2, border: '1px solid var(--border)', borderRadius: 6, cursor: 'pointer' }}/>
          <input className="input" value={branding.accent}
            onChange={(e) => setBranding({ ...branding, accent: e.target.value })}
            placeholder="#8E826A" style={{ ...inputStyle, fontFamily: 'monospace' }}/>
        </div>
      </Field>
    </>
  );
}

function FirstClientStep({ clientDraft, setClientDraft, clientsCount }) {
  return (
    <>
      <StepHeader title="Add your first client"
        subtitle={clientsCount > 0
          ? `You already have ${clientsCount} client${clientsCount === 1 ? '' : 's'}! Add another, or skip - we'll keep going.`
          : "Walking through with a real client makes the rest of the setup click. Add one now or skip to add later in bulk via Clients → Import."}/>
      <Field label="Name" required>
        <input className="input" value={clientDraft.name}
          onChange={(e) => setClientDraft({ ...clientDraft, name: e.target.value })}
          placeholder="Sarah Johnson" autoFocus style={inputStyle}/>
      </Field>
      <Field label="Email" required>
        <input className="input" type="email" value={clientDraft.email}
          onChange={(e) => setClientDraft({ ...clientDraft, email: e.target.value })}
          placeholder="sarah@example.com" style={inputStyle}/>
      </Field>
      <Field label="Phone (optional)">
        <input className="input" type="tel" value={clientDraft.phone}
          onChange={(e) => setClientDraft({ ...clientDraft, phone: e.target.value })}
          placeholder="+1 555 555-5555" style={inputStyle}/>
      </Field>
      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
        We'll email them a portal invite so they can see their bookings + invoices in one place.
      </div>
    </>
  );
}

// Inline template picker shown on the website step. Each card is a small
// visual: a swatch of the template's signature look + a label + a one-line
// vibe. We keep the picker to 6 of the 14 allowed templates - the most
// distinct visual styles - so the choice is fast. The full set + every
// section/page can be refined in /website later. Picking a template here
// is enough to mark the step complete and keep momentum.
const WEBSITE_TEMPLATES = [
  { id: 'clean',         label: 'Clean',         vibe: 'Bright, airy, professional',  swatch: ['#FFFFFF', '#0B0C08'] },
  { id: 'warm',          label: 'Warm',          vibe: 'Soft, friendly, inviting',    swatch: ['#F1E7D6', '#553C24'] },
  { id: 'bold',          label: 'Bold',          vibe: 'High-contrast, confident',    swatch: ['#0D0E0C', '#CFFF50'] },
  { id: 'editorial',     label: 'Editorial',     vibe: 'Magazine-style, refined',     swatch: ['#F8F4ED', '#1A1A1A'] },
  { id: 'wellness',      label: 'Wellness',      vibe: 'Calm, organic, grounded',     swatch: ['#E5E0D0', '#3F4937'] },
  { id: 'dark_premium',  label: 'Dark Premium',  vibe: 'Luxe, moody, after-hours',    swatch: ['#171717', '#D4AF37'] },
];

function WebsiteStep({ websiteStatus, websiteTemplate, setWebsiteTemplate }) {
  const launched = !!websiteStatus?.website?.launched;
  const currentHandle = websiteStatus?.website?.handle;

  return (
    <>
      <StepHeader title="Pick a template for your booking site"
        subtitle="One click picks the look. Your business name, services, and accent color are filled in automatically. You can refine every section, page, and color later in the full builder."/>

      {launched && (
        <div style={{
          padding: 12, borderRadius: 10, marginBottom: 8,
          background: 'color-mix(in srgb, var(--ok) 8%, transparent)',
          border: '1px solid color-mix(in srgb, var(--ok) 30%, transparent)',
          display: 'flex', alignItems: 'center', gap: 8, fontSize: 13,
        }}>
          <Icons.Check size={14} sw={2.4} stroke="var(--ok)"/>
          <span><strong>Your site is live</strong>{currentHandle ? <> at <code style={{ background: 'var(--surface)', padding: '1px 6px', borderRadius: 4, fontSize: 12 }}>/book/{currentHandle}</code></> : ''}.</span>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
        {WEBSITE_TEMPLATES.map((t) => {
          const selected = websiteTemplate === t.id;
          return (
            <button key={t.id} type="button"
              onClick={() => setWebsiteTemplate(selected ? '' : t.id)}
              style={{
                textAlign: 'left', padding: 0, cursor: 'pointer',
                background: 'var(--surface-2)',
                border: `2px solid ${selected ? 'var(--accent)' : 'var(--border)'}`,
                borderRadius: 12, overflow: 'hidden',
                transition: 'border-color 120ms ease, transform 120ms ease',
                transform: selected ? 'translateY(-1px)' : 'none',
              }}>
              <div style={{
                height: 64, display: 'flex',
                background: `linear-gradient(135deg, ${t.swatch[0]} 0%, ${t.swatch[0]} 60%, ${t.swatch[1]} 60%, ${t.swatch[1]} 100%)`,
              }}/>
              <div style={{ padding: '10px 12px' }}>
                <div style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                  {t.label}
                  {selected && <Icons.Check size={12} sw={2.4} stroke="var(--accent)"/>}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2, lineHeight: 1.4 }}>{t.vibe}</div>
              </div>
            </button>
          );
        })}
      </div>

      <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4 }}>
        Skip if you already have a site. You can embed an Ivy booking widget onto it instead.
        Want to fine-tune sections, pages, colors right now? <a href="/website" onClick={() => { try { localStorage.setItem('ivy_skip_onboarding_until', String(Date.now() + 24 * 3600_000)); } catch { /* private mode */ } }} style={{ color: 'var(--accent)', textDecoration: 'underline' }}>Open the full builder</a> (you can come back to finish onboarding any time).
      </div>
    </>
  );
}

function TourStep() {
  const stops = [
    { tab: 'Home', icon: 'Home',     desc: 'The home page. Today\'s bookings, revenue this month, unread messages - at a glance.' },
    { tab: 'Clients',   icon: 'Users',    desc: 'Every client + lead. Add, search, tag, drop notes. Click into a profile for their bookings + invoices.' },
    { tab: 'Calendar',  icon: 'Calendar', desc: 'Schedule. Click any slot to add a booking. Share drawer copies your booking link + QR.' },
    { tab: 'Money',   icon: 'Dollar',   desc: 'Invoices, quotes, memberships, gift cards. Year-end income export under "Export ▾".' },
    { tab: 'Messages',  icon: 'Chat',     desc: 'Text + email threads with each client. Voice memos auto-transcribe.' },
    { tab: 'Documents', icon: 'Doc',      desc: 'Contracts + intake forms. Send for e-signature, audit trail included.' },
    { tab: 'Automation', icon: 'Repeat',  desc: 'Ivy spots what you do the same way every time and offers to do it for you. Build your own workflows too.' },
    { tab: 'Ivy',   icon: 'Spark',    desc: 'Your AI assistant. Ask questions grounded in your real data: "why am I losing clients?"' },
  ];
  return (
    <>
      <StepHeader title="Quick tour"
        subtitle="A 30-second walkthrough of where everything lives, so you know exactly where to go after this."/>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {stops.map((s) => {
          const Icon = Icons[s.icon] || Icons.Check;
          return (
            <div key={s.tab} style={{
              display: 'flex', alignItems: 'flex-start', gap: 12,
              padding: '10px 14px', borderRadius: 10,
              background: 'var(--surface-2)', border: '1px solid var(--border)',
            }}>
              <div style={{
                width: 32, height: 32, borderRadius: 8,
                background: 'var(--accent-soft)', color: 'var(--accent)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                flexShrink: 0,
              }}>
                <Icon size={15} sw={1.7}/>
              </div>
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>{s.tab}</div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.5 }}>{s.desc}</div>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

function DoneStep({ skippedCount, trialEndsAt }) {
  return (
    <div style={{ textAlign: 'center', padding: '14px 0' }}>
      <div style={{
        width: 64, height: 64, borderRadius: 32, margin: '0 auto 18px',
        background: 'color-mix(in srgb, var(--ok) 18%, transparent)',
        color: 'var(--ok)',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      }}><Icons.Check size={32} sw={2.4}/></div>
      <h1 style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 30, fontWeight: 600, margin: '0 0 8px' }}>
        You're ready.
      </h1>
      <p style={{ color: 'var(--muted)', fontSize: 14.5, lineHeight: 1.6, maxWidth: 480, margin: '0 auto' }}>
        {skippedCount > 0
          ? "You're in. Here's how your free trial works. Then tap Finish to land on your dashboard."
          : "Everything's wired up. Here's how your free trial works. Then tap Finish to land on your dashboard."}
        {skippedCount > 0 && (
          <>
            <br/><br/>
            You skipped {skippedCount} step{skippedCount === 1 ? '' : 's'} for now. Your
            dashboard keeps a "Finish setting up" checklist, so you can come back
            to {skippedCount === 1 ? 'it' : 'them'} anytime.
          </>
        )}
      </p>

      <TrialTimeline trialEndsAt={trialEndsAt}/>
    </div>
  );
}

// Trial-priming timeline shown on the final onboarding step - sets
// expectations (and pre-sells the reminder emails) at the moment trust is
// highest, the way top funnels prime the paywall before it ever appears.
// Dates are derived from the workspace's real trial_ends_at; if it isn't
// loaded yet we fall back to TRIAL_DAYS from today so the screen never
// renders empty.
function TrialTimeline({ trialEndsAt }) {
  const fmt = (d) => d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const ends = trialEndsAt ? new Date(trialEndsAt) : new Date(Date.now() + TRIAL_DAYS * 86_400_000);
  const remind = new Date(ends.getTime() - 7 * 86_400_000);
  const today = new Date();

  const rows = [
    { when: `Today, ${fmt(today)}`, icon: 'Spark',
      text: 'Full access to everything - clients, calendar, invoices, messaging, your booking site. $0 charged today.' },
    { when: fmt(remind), icon: 'Bell',
      text: "We'll email you a friendly heads-up that your trial is ending - no surprises." },
    { when: fmt(ends), icon: 'Clock',
      text: `Your ${TRIAL_DAYS}-day trial ends. Keep everything running for $${IVY_PRICE}/week, or cancel anytime - your data's always yours.` },
  ];

  return (
    <div style={{
      maxWidth: 460, margin: '22px auto 0', textAlign: 'left',
      border: '1px solid var(--border)', borderRadius: 14,
      background: 'var(--surface-2)', padding: '18px 18px 8px',
    }}>
      {rows.map((r, i) => {
        const Icon = Icons[r.icon] || Icons.Check;
        const last = i === rows.length - 1;
        return (
          <div key={i} style={{ display: 'flex', gap: 12, position: 'relative', paddingBottom: last ? 10 : 16 }}>
            {/* Connector line down the rail between markers */}
            {!last && (
              <span style={{
                position: 'absolute', left: 15, top: 30, bottom: 0, width: 2,
                background: 'var(--border)',
              }}/>
            )}
            <div style={{
              flex: '0 0 auto', width: 32, height: 32, borderRadius: 99, zIndex: 1,
              background: 'var(--accent-soft)', color: 'var(--accent)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <Icon size={15} sw={1.8}/>
            </div>
            <div style={{ paddingTop: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg)' }}>{r.when}</div>
              <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5, marginTop: 2 }}>{r.text}</div>
            </div>
          </div>
        );
      })}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
        fontSize: 11.5, color: 'var(--muted)', padding: '8px 0 4px',
        borderTop: '1px solid var(--border)', marginTop: 4,
      }}>
        <Icons.Check size={12} sw={2.4} stroke="var(--ok)"/>
        $0 today · Cancel anytime
      </div>
    </div>
  );
}

// ─── Reusable bits ────────────────────────────────────────────────────

function PrimaryCTA({ currentStep, onContinue, busy }) {
  const label = currentStep === 'welcome' ? "Let's go"
              : currentStep === 'done'    ? 'Finish'
              : currentStep === 'tour'    ? 'Almost there'
              : currentStep === 'impact'  ? 'Continue'
              : currentStep === 'ready'   ? 'Continue'
              : currentStep === 'switch'  ? 'Continue'
              : 'Save & continue';
  return (
    <button onClick={onContinue} className="btn btn-primary onb-primary" disabled={busy}>
      {busy ? 'Saving…' : label}
      {!busy && <Icons.Arrow size={13} sw={1.8}/>}
    </button>
  );
}

function ProgressRow({ steps, currentStep, completed, skipped, onJump }) {
  const stepIdx = steps.findIndex((s) => s.id === currentStep);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      {steps.map((s, i) => {
        const isCurrent = s.id === currentStep;
        const isDone    = completed.includes(s.id);
        const isSkip    = skipped.includes(s.id);
        const visited   = isDone || isSkip || i <= stepIdx;
        return (
          /* The visible bar is 6px, but the button wraps it with vertical
             padding so the real touch target is ~26px tall - the bare 6px
             bar was nearly impossible to tap on a phone. */
          <button key={s.id} onClick={() => onJump(s.id)} disabled={!visited}
            title={s.label} aria-label={s.label}
            style={{
              flex: 1, padding: '10px 0', border: 0,
              background: 'transparent',
              cursor: visited ? 'pointer' : 'default',
            }}>
            <span style={{
              display: 'block', height: 6, borderRadius: 3,
              background: isCurrent ? 'var(--accent)'
                       : isDone    ? 'color-mix(in srgb, var(--ok) 60%, transparent)'
                       : isSkip    ? 'color-mix(in srgb, var(--warn) 40%, transparent)'
                       : visited   ? 'var(--border-strong)'
                       :             'var(--border)',
              transition: 'background 0.2s',
            }}/>
          </button>
        );
      })}
    </div>
  );
}

// "About you": the required core answers (goals, what's draining them,
// stage, where the business is based, how they heard about Ivy) plus the
// optional ideal client. Preset answers roll up into admin aggregates;
// the free text feeds Ivy's personalization. `errors` maps a question to
// its "what's missing" message (empty until the owner tries to continue).
function AboutStep({ about, setAbout, errors = {}, subtitle }) {
  const set = (patch) => setAbout((a) => ({ ...a, ...patch }));
  // Toggle helper: add `id` to the array if missing, remove if present.
  const toggle = (key) => (id) => setAbout((a) => {
    const cur = a[key] || [];
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    return { ...a, [key]: next };
  });
  return (
    <>
      <StepHeader
        title="A little about you"
        subtitle={subtitle || 'A few quick questions so Ivy can give advice that fits your business. Tap as many as apply.'}
      />

      <ChoiceField
        id="goal" required error={errors.goal}
        label="What are your goals with Ivy?"
        hint="Pick all that apply."
        options={GOAL_OPTIONS}
        values={about.goalIds} other={about.goalOther}
        onToggle={toggle('goalIds')}
        onOtherToggle={() => toggle('goalIds')(OTHER)}
        onOtherText={(v) => set({ goalOther: v })}
        otherPlaceholder="What's your goal?"
      />

      <ChoiceField
        id="challenge" required error={errors.challenge}
        label="What's draining you most right now?"
        hint="Be honest and pick all that apply. This is exactly what Ivy takes off your plate."
        options={CHALLENGE_OPTIONS}
        values={about.challengeIds} other={about.challengeOther}
        onToggle={toggle('challengeIds')}
        onOtherToggle={() => toggle('challengeIds')(OTHER)}
        onOtherText={(v) => set({ challengeOther: v })}
        otherPlaceholder="What else is draining you?"
      />

      <ValidationCard challengeIds={about.challengeIds} />

      <ChoiceField
        id="stage" required error={errors.stage}
        label="Where's your business at?"
        hint="Pick all that apply."
        options={STAGE_OPTIONS}
        values={about.stageIds}
        onToggle={toggle('stageIds')}
      />

      <LocationField value={about} error={errors.location}
        onChange={(next) => set({
          locationState: next.locationState,
          locationCountry: next.locationCountry,
          locationCountryOther: next.locationCountryOther,
        })}/>

      <HeardFromField about={about} error={errors.heardFrom}
        onToggle={toggle('heardFromIds')}
        onOtherText={(v) => set({ heardFromOther: v })}
        onReferralName={(v) => set({ referralName: v })}/>

      <Field
        label="Who's your ideal client? (optional)"
        hint="Ivy uses this to tailor advice, e.g. “busy professionals who want monthly massages.”">
        <input className="input" style={inputStyle} value={about.idealClient}
          onChange={(e) => set({ idealClient: e.target.value.slice(0, 500) })}
          placeholder="Describe your dream customer…"/>
      </Field>
    </>
  );
}

// Instant validation payoff for the pain-point question. The moment the
// owner names what's draining them, Ivy reflects it back ("you're not
// alone") and shows how she takes it off their plate - turning the stated
// struggle into "this is exactly why I'm here." Copy is grounded and
// conservative; no fabricated statistics presented as research.
const CHALLENGE_VALIDATION = {
  getting_paid: {
    stat: "You're not alone - solo owners often wait 20+ days to get paid.",
    fix: 'Ivy sends invoices, chases the unpaid ones, and reminds clients automatically - so you stop being your own collections department.',
  },
  organized: {
    stat: 'Scattered admin quietly eats hours every single week.',
    fix: 'Ivy keeps clients, bookings, payments, and messages in one place, so nothing slips through the cracks.',
  },
  no_shows: {
    stat: 'No-shows cost roughly 1 in every 12 sessions.',
    fix: 'Ivy sends automatic reminders and keeps a card on file, so empty slots stop costing you money.',
  },
  leads: {
    stat: 'Most solo businesses grow on referrals and follow-ups, not ads.',
    fix: "Ivy spots clients who've gone quiet and drafts the check-in that wins them back.",
  },
  marketing: {
    stat: "Marketing yourself is the first thing to slip when you're slammed.",
    fix: 'Ivy drafts posts, review requests, and client check-ins for you - in your voice.',
  },
};

function ValidationCard({ challengeIds }) {
  const picked = (challengeIds || []).filter((id) => id !== OTHER && CHALLENGE_VALIDATION[id]);
  if (!picked.length) return null;
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 12,
      padding: '14px 16px', borderRadius: 12,
      background: 'var(--accent-soft)', border: '1px solid var(--border)',
    }}>
      {picked.map((id) => {
        const v = CHALLENGE_VALIDATION[id];
        return (
          <div key={id} style={{ display: 'flex', gap: 10 }}>
            <span style={{ flex: '0 0 auto', color: 'var(--accent)', marginTop: 1 }}>
              <Icons.Spark size={15} sw={2}/>
            </span>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg)', lineHeight: 1.45 }}>{v.stat}</div>
              <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5, marginTop: 2 }}>{v.fix}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Small stat card, mirroring the marketing ROI calculator's Stat but kept
// local so onboarding follows its own local-primitive convention.
function StatCard({ label, value, sub, emphasis }) {
  return (
    <div>
      <div style={{
        fontSize: 11.5, fontWeight: 600, color: 'var(--muted)',
        letterSpacing: '0.06em', textTransform: 'uppercase',
      }}>{label}</div>
      <div style={{
        fontFamily: 'var(--font-display)', fontSize: emphasis ? 27 : 21, fontWeight: 600,
        color: emphasis ? 'var(--accent)' : 'var(--fg)',
        lineHeight: 1.1, marginTop: 6, letterSpacing: '-0.02em',
      }}>{value}</div>
      <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4 }}>{sub}</div>
    </div>
  );
}

// "Here's what Ivy sees for you" - the proof beat. A brand-new workspace
// has no real data yet, so this is an HONEST projection seeded from the
// owner's own answers, using the same conservative assumptions as the
// marketing ROI calculator (see impact.js). Always framed "typical for a
// business like yours," never as a reading of their real account.
function ImpactStep({ about, businessType }) {
  const impact = useMemo(
    () => computeImpact({ challengeIds: about.challengeIds, stageIds: about.stageIds, businessType }),
    [about.challengeIds, about.stageIds, businessType],
  );
  const stats = [
    { key: 'hours',     label: 'Admin hours back',  value: `${impact.reclaimedHours} hrs/mo`, sub: 'billing + reminders, automated' },
    { key: 'recovered', label: 'Revenue recovered', value: `~$${impact.recovered.toLocaleString()}/mo`,
      sub: impact.takesAppointments ? 'reclaimed time + fewer no-shows' : 'reclaimed admin time' },
    { key: 'total',     label: 'Tools replaced',    value: `$${STACK_TOTAL}/mo → ~$${IVY_PRICE_MONTHLY_EQUIV}/mo`, sub: 'one app instead of a stack' },
  ];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <StepHeader
        title="Here's what Ivy sees for you"
        subtitle="A conservative estimate for a business like yours - before you've entered a thing. Your real numbers usually land higher."
      />
      <div style={{
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 14,
        padding: 18, background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 12,
      }}>
        {stats.map((s) => (
          <StatCard key={s.key} label={s.label} value={s.value} sub={s.sub} emphasis={impact.emphasis === s.key}/>
        ))}
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.55 }}>
        Based on a $75/hr rate, Ivy automating ~60% of admin time, and reminders +
        card-on-file recovering typical no-shows. It's an estimate to show the upside -
        not a reading of your account.
      </div>
    </div>
  );
}

function MissingSummary({ errors }) {
  const n = Object.keys(errors || {}).length;
  if (!n) return null;
  return <ErrorBox>{n === 1 ? 'One answer is missing. It is marked above.' : `${n} answers are missing. They are marked above.`}</ErrorBox>;
}

function ErrorBox({ children }) {
  return (
    <div role="alert" style={{
      padding: '8px 12px', borderRadius: 8,
      background: 'rgba(155,44,44,0.10)', border: '1px solid rgba(155,44,44,0.30)',
      color: 'var(--danger)', fontSize: 13,
    }}>{children}</div>
  );
}

function StepHeader({ title, subtitle }) {
  return (
    <div style={{ marginBottom: 4 }}>
      <h2 style={{
        fontFamily: 'var(--font-display)', fontStyle: 'italic',
        fontSize: 24, fontWeight: 600, margin: '0 0 6px',
      }}>{title}</h2>
      <p style={{ color: 'var(--muted)', fontSize: 13.5, margin: 0, lineHeight: 1.55 }}>{subtitle}</p>
    </div>
  );
}

function Field({ label, hint, required, children }) {
  return (
    <div>
      <label style={{
        display: 'block', fontSize: 11.5, fontWeight: 600,
        color: 'var(--muted)', letterSpacing: '0.04em',
        textTransform: 'uppercase', marginBottom: 6,
      }}>{label}{required && <span style={{ color: 'var(--danger)' }}> *</span>}</label>
      {labelled(children, label)}
      {hint && <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 6, lineHeight: 1.5 }}>{hint}</div>}
    </div>
  );
}

// 16px so mobile Safari never zooms on focus (global.css enforces 16px
// under 720px with !important; matching it here keeps desktop consistent).
const inputStyle = { padding: '10px 12px', fontSize: 16, width: '100%' };

// Tiny uppercase label used above the add-a-service fields.
const fieldLabelStyle = {
  fontSize: 10.5, fontWeight: 600, color: 'var(--muted)',
  textTransform: 'uppercase', letterSpacing: '0.05em',
};

function Shell({ tweaks, children }) {
  return (
    <div className={`app-root dir-${tweaks.direction}`} style={{
      minHeight: '100vh', padding: 'clamp(16px, 5vh, 40px) clamp(12px, 4vw, 24px)',
      background: 'var(--page)',
      display: 'flex', flexDirection: 'column', alignItems: 'center',
    }}>
      <div style={{ width: '100%', maxWidth: 680 }}>{children}</div>
    </div>
  );
}

// Banner shown at the top of the wizard when a Stripe Connect attempt
// bounces back here with a status / error param. Success cases are
// short-and-positive ("You're connected - keep going"); failures point
// at the env var or Connect activation flow.
const STRIPE_BOUNCE_MSGS = {
  connected:  { tone: 'ok',   title: 'Stripe is connected.',         body: 'You\'re ready to take cards. You can keep going with onboarding.' },
  pending:    { tone: 'warn', title: 'Stripe is verifying your account', body: 'You can continue setting up Ivy. Charges work as soon as Stripe finishes verification.' },
  incomplete: { tone: 'warn', title: 'Stripe form not finished',     body: 'You left the Stripe form before submitting. Click Connect Stripe again to resume - your account is saved.' },
  no_key:     { tone: 'err',  title: 'Card payments are not available right now', body: 'This is a set-up problem on Ivy\'s side, not yours. Skip this step for now. You can connect Stripe later from Money.' },
  bad_key:    { tone: 'err',  title: 'Card payments are not available right now', body: 'This is a set-up problem on Ivy\'s side, not yours. Skip this step for now. You can connect Stripe later from Money.' },
  connect_not_enabled: { tone: 'err', title: 'Card payments are not available right now', body: 'This is a set-up problem on Ivy\'s side, not yours. Skip this step for now. You can connect Stripe later from Money.' },
  wrong_mode: { tone: 'err',  title: 'Your Stripe connection needs to be redone', body: 'The Stripe account saved here no longer matches. Open Money after set-up to disconnect it and connect again.' },
  unsupported_country: { tone: 'err', title: 'Country not supported yet', body: 'Ivy currently only supports US Stripe accounts. Email hello@joinivy.ai to enable your region.' },
  verify_email: { tone: 'warn', title: 'Confirm your email first', body: 'Before you can take card payments, we need to know your email address is yours. Open the link we emailed you when you signed up, then connect Stripe. You can keep setting up in the meantime.', resend: true },
  on_hold:    { tone: 'err',  title: 'This account is on hold', body: 'Card payments cannot be set up while your account is being reviewed. Email hello@joinivy.ai and we will sort it out.' },
  error:      { tone: 'err',  title: 'Couldn\'t finish the Stripe step', body: 'Something went wrong. You can skip this and try again from Money once you\'re in.' },
};
function StripeBounceBanner({ search, nav }) {
  const params = new URLSearchParams(search);
  const status  = params.get('stripe');         // connected | pending | incomplete | error
  const errCode = params.get('stripeError');    // no_key | bad_key | …
  const code = errCode || status;
  if (!code) return null;
  const info = STRIPE_BOUNCE_MSGS[code] || STRIPE_BOUNCE_MSGS.error;
  const detail = params.get('detail') || params.get('stripeMsg') || '';
  const dismiss = () => nav('/onboarding', { replace: true });
  const palette = {
    ok:   { bg: 'rgba(58,141,68,0.12)',  border: 'rgba(58,141,68,0.35)',  fg: 'var(--ok)' },
    warn: { bg: 'rgba(214,158,46,0.12)', border: 'rgba(214,158,46,0.35)', fg: 'var(--warn)' },
    err:  { bg: 'rgba(214,88,80,0.12)',  border: 'rgba(214,88,80,0.35)',  fg: 'var(--danger)' },
  }[info.tone];
  return (
    <div style={{
      padding: '12px 14px', borderRadius: 10, marginBottom: 14,
      background: palette.bg, border: '1px solid ' + palette.border,
      display: 'flex', alignItems: 'flex-start', gap: 10,
    }}>
      <div style={{ marginTop: 1, color: palette.fg, fontWeight: 700, fontSize: 14, minWidth: 16 }}>
        {info.tone === 'ok' ? '✓' : info.tone === 'warn' ? '!' : '×'}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--fg)' }}>{info.title}</div>
        <div style={{ marginTop: 2, fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.5 }}>{info.body}</div>
        {info.resend && <ResendVerifyLink/>}
        {detail && (
          <details style={{ marginTop: 4, fontSize: 11.5, color: 'var(--muted)' }}>
            <summary style={{ cursor: 'pointer' }}>Technical detail</summary>
            <code style={{ display: 'block', marginTop: 4, padding: 6, background: 'var(--surface-2)', borderRadius: 6, wordBreak: 'break-word' }}>{detail}</code>
          </details>
        )}
      </div>
      <button onClick={dismiss} aria-label="Dismiss"
        style={{
          flexShrink: 0, padding: '4px 8px', fontSize: 11, cursor: 'pointer',
          background: 'transparent', color: 'var(--muted)',
          border: '1px solid var(--border)', borderRadius: 6,
        }}>Dismiss</button>
    </div>
  );
}
