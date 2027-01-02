// Ten things a first-time user tripped over (audit of January 2027), each
// fixed and held here:
//
//   1. a published website's "book" links went to /book/<website handle>,
//      which is a dead page whenever the booking page has another name
//   2. "Cancel" in the Calendar's upcoming list cancelled at once (and
//      emailed the client) with no question asked
//   3. a client who followed "Manage or cancel" and pressed "Create an
//      account" landed on the BUSINESS sign-up, with its free trial
//   4. the sign-up hint said "two required boxes"; an owner must tick three
//   5. a new service was listed after "Done" but lost unless "Save services"
//      was pressed too (and a second save made a duplicate)
//   6. a website could be published with the example reviews and prices
//   7. the owner's booking note read as private but is emailed to the client
//   8. a new group chat started as "Open", showing clients to each other
//   9. "$0 today" everywhere, and no word that a card is needed to start
//  10. "Sell to client" gave a package away without saying nothing is charged
//
// [1]-[3] call the real code; [4] drives the built site in a real browser
// (skipped when dist/ is missing outside CI, like browser-flows).
//   node --import ./tests/bootstrap.mjs tests/first-time-user-fixes.test.mjs
process.env.STRIPE_SECRET_KEY ||= 'sk_test_browser_tests_only';
import fs from 'node:fs';
import { startLocalApp, launchBrowser, captureOutbound, watchPage, distIsBuilt } from './_lib/local-app.mjs';

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { seedBusiness } = await import('./_lib/browser-seed.mjs');
const { loadPublicSite } = await import('../api/_lib/publicSite.js');
const { renderSiteHtml } = await import('../api/_lib/siteHtml.js');
const { findSampleContent } = await import('../src/features/website/sampleContent.js');
const { SECTION_TYPES } = await import('../src/features/website/sections.js');
const { signSession } = await import('../api/_lib/auth.js');

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

await ensureSchemaApplied();
const tag = `ftu${Date.now().toString(36)}`;
const biz = await seedBusiness(tag);
// The website's handle is NOT the booking page's name, as happens whenever
// the site suggests a handle from the business name.
const HANDLE = `${tag}-site`;
const sections = [
  { id: 'b1', type: 'booking', visible: true, data: { headline: 'Book a Session', sub: '', handle: '' } },
  { id: 'b2', type: 'booking', visible: true, data: { headline: 'Other calendar', sub: '', handle: 'someone-else' } },
];
await sql`INSERT INTO websites (workspace_id, handle, business_name, template, sections, published_sections, published_at, visibility, launched)
  VALUES (${biz.workspaceId}, ${HANDLE}, 'Rivers Massage', 'clean', ${JSON.stringify(sections)}::jsonb, ${JSON.stringify(sections)}::jsonb, NOW(), 'public', TRUE)`;

console.log('\n[1] a published website books on the business\'s real booking page');
{
  const site = await loadPublicSite({ handle: HANDLE });
  assert(site.kind === 'ok' && site.site.bookingSlug === biz.slug, 'the site payload carries the booking page name');
  const html = renderSiteHtml({ site: site.site, page: site.page, nav: site.nav, handle: HANDLE, currentSlug: '', host: 'localhost' });
  assert(html.includes(`href="/book/${biz.slug}"`), 'the booking section links to /book/<booking page name>');
  assert(!html.includes(`href="/book/${HANDLE}"`), 'and never to /book/<website handle>');
  assert(html.includes('href="/book/someone-else"'), 'a page the owner typed for a section is still honoured');
  const noCal = renderSiteHtml({ site: { ...site.site, bookingSlug: null }, page: site.page, nav: site.nav, handle: HANDLE, currentSlug: '', host: 'localhost' });
  assert(noCal.includes(`href="/book/${HANDLE}"`), 'with no booking page name on record, the handle is the last resort');
  const client = read('src/features/website/PublicSite.jsx') + read('src/features/website/SectionRenderer.jsx');
  assert(/bookingHref: `\/book\/\$\{site\.bookingSlug \|\| site\.handle \|\| handle\}`/.test(client), 'the in-browser site builds the same link');
  assert(/function Booking\(\{ data, handle \}\) \{\s*const \{ bookingHref \} = useContext\(SiteLinkContext\)/.test(client), 'and its booking section uses it');
}

console.log('\n[2] example reviews and prices are named before a site is published');
{
  const fresh = (type) => ({ id: type, type, visible: true, data: SECTION_TYPES[type].default('Rivers Massage') });
  const all = findSampleContent({ pages: [], sections: [fresh('testimonials'), fresh('services'), fresh('about')] });
  assert(all.length === 3 && all.map((x) => x.kind).join() === 'reviews,services,about', 'a fresh site: reviews, services and About are all flagged');
  assert(/Alex R\., Maya K\./.test(all[0].text) && /Intro session \$45/.test(all[1].text), 'and the message names them');
  const mine = fresh('testimonials');
  mine.data.items = [{ id: 'x', name: 'Alex R.', role: '', text: 'She fixed my shoulder in two visits.', rating: 5 }];
  assert(findSampleContent({ sections: [mine] }).length === 0, 'a review the owner wrote is not flagged, whatever the name');
  const priced = fresh('services');
  priced.data.items = priced.data.items.map((i) => ({ ...i, price: '$60' }));
  assert(findSampleContent({ sections: [priced] }).length === 0, 'a service whose price was changed is not flagged');
  const hidden = { ...fresh('testimonials'), visible: false };
  assert(findSampleContent({ sections: [hidden] }).length === 0, 'a hidden section is not flagged (it is not published)');
  assert(findSampleContent({ pages: [{ slug: '', sections: [] }, { slug: 'about', sections: [fresh('about')] }] }).length === 1, 'every page is checked, not only the first');
  assert(findSampleContent(null).length === 0 && findSampleContent({}).length === 0, 'nothing to check is not an error');
  const editor = read('src/features/website/Editor.jsx');
  assert(/const handlePublish = async \(\) => \{[\s\S]{0,200}findSampleContent\(site\)[\s\S]{0,700}if \(!goAhead\) return;[\s\S]{0,80}setPublishing\(true\)/.test(editor), 'Publish asks first, and stops when the owner goes back');
}

console.log('\n[3] wording and defaults');
{
  const auth = read('src/features/auth/AuthPage.jsx');
  assert(/check the \{role === 'owner' \? 'three' : 'two'\} required boxes above/.test(auth), 'sign-up hint counts three boxes for an owner, two for a client');
  assert(!/<Link to="\/signup"/.test(auth) && !/<Link to="\/signin"/.test(auth), 'the sign-in / sign-up links no longer drop where the person was headed');
  const booking = read('src/features/calendar/AddBookingModal.jsx');
  assert(/label="Note to the client \(optional\)"/.test(booking) && /The client sees this in their confirmation email\./.test(booking), 'the booking note says the client sees it');
  assert(!/Anything to remember about this booking/.test(booking), 'and no longer reads as a private reminder');
  const groups = read('src/features/messages/GroupChats.jsx');
  assert(/const \[mode, setMode\] = useState\('broadcast'\);/.test(groups), 'a new group starts as Broadcast');
  const drawer = read('src/features/clients/ClientDrawer.jsx');
  assert(/It does not take payment\s+or send an invoice/.test(drawer) && /Add sessions, no charge/.test(drawer) && !/Sell to client'/.test(drawer), 'the package form says nothing is charged');
  const pricing = read('src/features/marketing/site/SitePricing.jsx');
  const cardLine = 'You add a card to start the trial, and it is not charged until the trial ends.';
  assert(pricing.split(cardLine).length === 3, 'the free-trial answer says a card is needed, in the page and in its search-engine copy');
  assert(/\$0 today, card needed to start/.test(read('src/features/marketing/site/SiteHome.jsx')), 'the home page says so beside "$0 today"');
  assert(/Card needed to start/.test(auth), 'the sign-up form says so');
  assert(/To start the trial you add a payment method next\./.test(read('src/features/onboarding/OnboardingPage.jsx')), 'set-up says so before the card is asked for');
  const changed = ['src/features/auth/AuthPage.jsx', 'src/features/calendar/AddBookingModal.jsx', 'src/features/calendar/Calendar.jsx', 'src/features/clients/ClientDrawer.jsx',
    'src/features/website/sampleContent.js', 'src/features/calendar/PackagesDrawer.jsx'];
  const added = ['Note to the client (optional)', 'The client sees this in their confirmation email.', 'is told by email that it was cancelled', 'It does not take payment',
    'Your site still has example text', 'Example reviews, not from your clients', 'To give one to a client, open the client and press Sell package.'];
  assert(added.every((t) => !/[\u2013\u2014]/.test(t)) && changed.every((f) => added.some((t) => read(f).includes(t)) || f.endsWith('AuthPage.jsx')), 'the new wording is in place and has no long dashes');
}

console.log('\n[4] in a real browser');
if (!distIsBuilt()) {
  if (process.env.CI) { console.log('  ✗ dist/ is missing. CI builds before it tests, so this is a failure.'); fail++; }
  else console.log('  dist/ not found (run `npm run build` first) - browser part skipped.');
} else {
  captureOutbound();
  const app = await startLocalApp();
  const browser = await launchBrowser();
  try {
    // ── a visitor: the published site, and the client sign-up path ──
    const visitor = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const vp = await visitor.newPage();
    const vProblems = watchPage(vp);
    await vp.goto(`${app.url}/site/${HANDLE}`, { waitUntil: 'domcontentloaded' });
    const link = vp.getByRole('link', { name: /Open booking (page|calendar)/ }).first();
    await link.waitFor({ timeout: 15000 });
    assert((await link.getAttribute('href')) === `/book/${biz.slug}`, 'published site: the booking button points at the real booking page');
    await link.click();
    await vp.getByText('Free Consultation').first().waitFor({ timeout: 15000 });
    assert(!(await vp.getByText('Booking page not found').count()), 'and it opens the booking page, with the business\'s service on it');

    await vp.goto(`${app.url}/signin?next=/me/bookings`, { waitUntil: 'domcontentloaded' });
    await vp.getByRole('link', { name: 'Create an account' }).click();
    await vp.getByRole('heading', { name: 'Create your client account' }).waitFor({ timeout: 15000 });
    const u = new URL(vp.url());
    assert(u.pathname === '/signup' && u.searchParams.get('mode') === 'client' && u.searchParams.get('next') === '/me/bookings', 'a client headed for their bookings gets the client sign-up, and keeps the destination');
    assert(!(await vp.getByText(/HIPAA/).count()), 'with no business-only tick box');
    await vp.getByText(/check the two required boxes above/).waitFor({ timeout: 5000 });
    assert(true, 'client sign-up hint: two required boxes');
    await vp.goto(`${app.url}/signup`, { waitUntil: 'domcontentloaded' });
    await vp.getByText(/check the three required boxes above/).waitFor({ timeout: 15000 });
    assert(true, 'owner sign-up hint: three required boxes');
    assert(await vp.getByText(/Card needed to start/).count() > 0, 'and it says a card is needed to start');
    assert(vProblems.length === 0, `visitor pages: no errors (${vProblems.join(' | ') || 'none'})`);
    await visitor.close();

    // ── the owner ──
    const owner = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await owner.addCookies([{ name: 'ivy_session', value: signSession(biz.ownerId), url: app.url, httpOnly: true }]);
    const op = await owner.newPage();
    const oProblems = watchPage(op);
    // The seeded owner has not answered the set-up questions; that sheet
    // would cover the page and is not what is checked here.
    await op.route('**/api/me', async (route) => {
      const resp = await route.fetch(); const body = await resp.json().catch(() => null);
      if (body && Array.isArray(body.onboardingAnswersMissing)) body.onboardingAnswersMissing = [];
      await route.fulfill({ response: resp, json: body });
    });

    // 5. a service added on the Money page is saved when its form is closed
    await op.goto(`${app.url}/finance?section=services`, { waitUntil: 'domcontentloaded' });
    await op.getByRole('button', { name: 'Add service' }).click();
    const nameBox = op.locator('input[value="New service"]').first();
    await nameBox.waitFor({ timeout: 15000 });
    await nameBox.fill('Hot stone massage');
    const saved = op.waitForResponse((r) => /\/api\/calendar\/services$/.test(new URL(r.url()).pathname) && r.request().method() === 'PUT');
    await op.getByRole('button', { name: 'Done', exact: true }).click();
    assert((await saved).ok(), 'closing the service form saves it');
    const inDb = async () => (await sql`SELECT COUNT(*)::int AS n FROM services WHERE workspace_id = ${biz.workspaceId} AND name = 'Hot stone massage'`).rows[0].n;
    assert(await inDb() === 1, 'the service is stored');
    await op.getByText('Hot stone massage').first().waitFor({ timeout: 5000 });
    assert(!(await op.getByTestId('services-unsaved').count()), 'and nothing is left marked as unsaved');
    const again = op.waitForResponse((r) => /\/api\/calendar\/services$/.test(new URL(r.url()).pathname) && r.request().method() === 'PUT');
    await op.getByRole('button', { name: 'Save services' }).click();
    await again;
    assert(await inDb() === 1, 'saving again does not make a second copy');
    // (the page drops ?section= from its address once open, so go there again)
    await op.goto(`${app.url}/calendar`, { waitUntil: 'domcontentloaded' });
    await op.goto(`${app.url}/finance?section=services`, { waitUntil: 'domcontentloaded' });
    await op.getByText('Hot stone massage').first().waitFor({ timeout: 15000 });
    assert(true, 'it is still there after leaving and coming back');

    // 2. the Calendar's list asks before cancelling
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const made = await op.evaluate(async (b) => {
      const r = await fetch('/api/calendar/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(b) });
      return { status: r.status, body: await r.json().catch(() => null) };
    }, { serviceId: biz.serviceId, clientName: 'Sam Okafor', clientEmail: biz.clientEmail, date: day, startMin: 600, endMin: 630, notes: null });
    assert(made.status < 300 && made.body?.booking?.id, `a booking to cancel was made (${made.status})`);
    const bookingId = made.body?.booking?.id;
    const cancelledAt = async () => (await sql`SELECT cancelled_at FROM bookings WHERE id = ${bookingId}`).rows[0]?.cancelled_at;
    await op.goto(`${app.url}/calendar`, { waitUntil: 'domcontentloaded' });
    const row = op.locator('div', { hasText: 'Upcoming bookings' }).last();
    await row.waitFor({ timeout: 15000 });
    await op.getByRole('button', { name: 'Cancel', exact: true }).first().click();
    const dialog = op.getByRole('alertdialog');
    await dialog.waitFor({ timeout: 5000 });
    assert(/Cancel this booking\?/.test(await dialog.innerText()) && /is told by email/.test(await dialog.innerText()), 'Cancel in the upcoming list asks first, and says the client is emailed');
    await dialog.getByRole('button', { name: 'Keep it' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 5000 });
    assert(!(await cancelledAt()), '"Keep it" leaves the booking alone');
    await op.getByRole('button', { name: 'Cancel', exact: true }).first().click();
    const gone = op.waitForResponse((r) => /\/api\/calendar\/bookings/.test(r.url()) && ['DELETE', 'PATCH', 'POST'].includes(r.request().method()));
    await op.getByRole('alertdialog').getByRole('button', { name: 'Cancel booking' }).click();
    await gone;
    assert(!!(await cancelledAt()), 'confirming cancels it');
    assert(oProblems.length === 0, `owner pages: no errors (${oProblems.join(' | ') || 'none'})`);
    await owner.close();
  } catch (e) {
    fail++; console.log('  ✗ stopped:', String(e.message).split('\n')[0]);
    if (process.env.FTU_DEBUG_SHOT) {
      for (const c of browser.contexts()) for (const pg of c.pages()) { console.log('   url:', pg.url()); await pg.screenshot({ path: process.env.FTU_DEBUG_SHOT }).catch(() => {}); }
    }
  } finally {
    await browser.close();
    await app.close?.();
  }
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
