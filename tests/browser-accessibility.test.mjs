// Accessibility check of the pages people actually use, in a real browser,
// at a desktop and a phone screen size, with the axe engine (the checks
// behind most accessibility audits). It covers WCAG 2.0, 2.1 and 2.2 at
// levels A and AA, as far as a machine can test them: text contrast, names
// on buttons and form fields, image alternatives, heading and landmark
// structure, tap-target size, and so on.
//
// A finding axe rates "serious" or "critical" fails the suite; lesser ones
// are printed. What no tool can check (does the reading order make sense,
// is the alternative text any good, can every flow be finished with a
// keyboard) still needs a person, so a pass here is a floor, not a
// certificate.
//
// Public pages are scanned signed out; the owner app and the client portal
// are scanned signed in, on test data.
//
// Needs the built site: `npm run build`, then
//   node --import ./tests/bootstrap.mjs tests/browser-accessibility.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalApp, launchBrowser, captureOutbound, distIsBuilt, VIEWPORTS } from './_lib/local-app.mjs';

if (!distIsBuilt()) {
  if (process.env.CI) {
    console.log('browser-accessibility.test: dist/ is missing. CI builds before it tests, so this is a failure.');
    process.exit(1);
  }
  console.log('browser-accessibility.test: dist/ not found (run `npm run build` first) - nothing to scan, passing.');
  process.exit(0);
}

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { signSession } = await import('../api/_lib/auth.js');
const { seedBusiness } = await import('./_lib/browser-seed.mjs');
const { sql } = await import('../api/_lib/db.js');

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const axeSource = fs.readFileSync(path.join(ROOT, 'node_modules', 'axe-core', 'axe.min.js'), 'utf8');
const STANDARD = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const BLOCKING = new Set(['serious', 'critical']);

await ensureSchemaApplied();
const out = captureOutbound();
const app = await startLocalApp();
const browser = await launchBrowser();
const biz = await seedBusiness(`ax-${Date.now().toString(36)}`);
// Close one weekday, two days out, so the booking page always shows a day that
// cannot be booked. Without this that look only appeared once today's hours
// had passed, and a too-faint date number got through every earlier run.
const closedWeekday = String(new Date(Date.now() + 2 * 86400_000).getUTCDay());
await sql`UPDATE calendar_settings SET availability = availability - ${closedWeekday} WHERE workspace_id = ${biz.workspaceId}`;

// [path, text that proves the right screen rendered, optional selector for a
// state the scan must include]
const GROUPS = [
  { who: 'public pages, signed out', user: null, pages: [
    ['/', /solo/i],
    ['/pricing', /pricing/i],
    ['/features', /features/i],
    ['/tour', /dashboard/i],
    ['/about', /Ivy/],
    ['/support', /support/i],
    ['/security', /security/i],
    ['/signin', /Sign in/],
    ['/signup', /Create your account/],
    ['/forgot-password', /password/i],
    ['/privacy', /Privacy/],
    ['/terms', /Terms/],
    ['/accessibility', /Accessibility/],
    [`/book/${biz.slug}`, /Rivers Massage/, '.pb-day.closed'],
    [`/invoice/${biz.invoiceToken}`, /INV-1001/],
  ] },
  { who: 'owner app, signed in', user: biz.ownerId, pages: [
    ['/dashboard', /Jordan|Rivers/],
    ['/clients', /Sam Okafor/],
    ['/calendar', /Calendar/],
    ['/finance', /INV-1001|Invoices/],
    ['/messages', /Messages/],
    ['/account', /Account/],
  ] },
  { who: 'client portal, signed in', user: biz.clientUserId, pages: [
    ['/me', /Rivers Massage/],
    ['/me/bookings', /Bookings/],
    ['/me/invoices', /INV-1001/],
    ['/me/messages', /Messages/],
    ['/me/profile', /Profile/],
  ] },
];

const lesser = new Map();
let scanned = 0;

try {
  for (const size of VIEWPORTS) {
    const { name, ...device } = size;
    for (const group of GROUPS) {
      console.log(`\n[${name}] ${group.who}`);
      // bypassCSP: the site's own policy (rightly) refuses injected script,
      // and the scanner has to be injected.
      const context = await browser.newContext({ ...device, bypassCSP: true });
      if (group.user) await context.addCookies([{ name: 'ivy_session', value: signSession(group.user), url: app.url }]);
      const page = await context.newPage();
      for (const [route, proof, mustShow] of group.pages) {
        await page.goto(app.url + route, { waitUntil: 'networkidle' });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(400); // entrance transitions settle
        const landed = new URL(page.url()).pathname;
        const text = await page.locator('body').innerText();
        const label = route.length > 30 ? `${route.slice(0, 22)}…` : route;
        if (landed !== route || !proof.test(text)) {
          assert(false, `${label} did not render the expected screen (ended at ${landed})`);
          continue;
        }
        if (mustShow && await page.locator(mustShow).count() === 0) {
          assert(false, `${label} did not show ${mustShow}, so that look was not scanned`);
          continue;
        }
        await page.evaluate(axeSource);
        const result = await page.evaluate((tags) => window.axe.run(document, { runOnly: { type: 'tag', values: tags } }), STANDARD);
        scanned++;
        const blocking = result.violations.filter((v) => BLOCKING.has(v.impact));
        for (const v of result.violations.filter((x) => !BLOCKING.has(x.impact))) {
          lesser.set(`${v.impact} ${v.id}: ${v.help}`, (lesser.get(`${v.impact} ${v.id}: ${v.help}`) || 0) + 1);
        }
        const detail = blocking.map((v) => `${v.id} (${v.nodes.length}): ${v.help}. First: ${String(v.nodes[0]?.html || '').slice(0, 140)} - ${String(v.nodes[0]?.any?.[0]?.message || v.nodes[0]?.failureSummary || '').slice(0, 160)}`).join(' || ');
        assert(blocking.length === 0, `${label} has no serious or critical finding (${result.passes.length} checks passed)${detail ? `: ${detail}` : ''}`);
      }
      await context.close();
    }
  }

  console.log('\n[summary]');
  const expected = VIEWPORTS.length * GROUPS.reduce((n, g) => n + g.pages.length, 0);
  assert(scanned === expected, `every listed screen was scanned at every size (${scanned} of ${expected})`);
  assert(app.serverErrors.length === 0, `no request ended in a server error${app.serverErrors.length ? `: ${app.serverErrors.slice(0, 4).join(' | ')}` : ''}`);
  if (lesser.size) {
    console.log('  Lesser findings (not failing):');
    for (const [k, n] of lesser) console.log(`    ${k} - on ${n} scan(s)`);
  } else {
    console.log('  No lesser findings either.');
  }
} catch (e) {
  fail++;
  console.log('  ✗ the run stopped early:', String(e?.message || e).split('\n').slice(0, 6).join(' / '));
} finally {
  await browser.close();
  await app.close();
  out.restore();
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
