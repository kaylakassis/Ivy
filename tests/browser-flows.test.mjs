// The four journeys money and sign-ups depend on, driven in a real browser
// against the built site and the real API handlers, at a desktop and a
// phone screen size:
//
//   1. a new owner signs up, opens the link in the confirmation email and
//      lands in set-up
//   2. a visitor books an appointment on a business's public booking page
//   3. a client pays an invoice by card and comes back to a paid invoice
//   4. that client signs in to their portal and finds the booking and the
//      receipt
//
// Every other suite calls handlers directly, so none of them would notice a
// form that no longer submits, a button hidden off-screen on a phone, or a
// page that crashes on load. This one does.
//
// Nothing leaves the machine. Email is captured; Stripe is a stand-in that
// records the request, returns a Checkout address, and serves a two-link
// page at that address in place of Stripe's hosted one. What Stripe itself
// does with the request is covered by the payment suites and by the
// test-mode evidence in docs/, not here.
//
// Needs the built site: `npm run build`, then
//   node --import ./tests/bootstrap.mjs tests/browser-flows.test.mjs
process.env.STRIPE_SECRET_KEY ||= 'sk_test_browser_tests_only';

import { startLocalApp, launchBrowser, captureOutbound, watchPage, distIsBuilt, VIEWPORTS } from './_lib/local-app.mjs';

if (!distIsBuilt()) {
  if (process.env.CI) {
    console.log('browser-flows.test: dist/ is missing. CI builds before it tests, so this is a failure.');
    process.exit(1);
  }
  console.log('browser-flows.test: dist/ not found (run `npm run build` first) - nothing to drive, passing.');
  process.exit(0);
}

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { seedBusiness, PASSWORD } = await import('./_lib/browser-seed.mjs');

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

await ensureSchemaApplied();
// The limit on new owner accounts per hour is shared by the whole test
// database; earlier suites may have used it up.
await sql`DELETE FROM rate_limits WHERE key = 'signup:owner:global'`;

const out = captureOutbound();

// ── Stand-in for Stripe ──────────────────────────────────────────────────
const stripe = { requests: [], sessions: new Map() };
out.reply('api.stripe.com', (url, init) => {
  const form = Object.fromEntries(new URLSearchParams(String(init.body || '')));
  const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  stripe.requests.push({ method: init.method || 'GET', path: url.pathname, form, headers });
  if (url.pathname === '/v1/checkout/sessions' && init.method === 'POST') {
    const id = `cs_test_${stripe.sessions.size + 1}_${Date.now().toString(36)}`;
    const metadata = Object.fromEntries(Object.entries(form).filter(([k]) => /^metadata\[/.test(k)).map(([k, v]) => [k.slice(9, -1), v]));
    const session = {
      id, object: 'checkout.session', mode: form.mode, status: 'open', payment_status: 'unpaid',
      url: `https://checkout.stripe.com/c/pay/${id}`,
      success_url: form.success_url, cancel_url: form.cancel_url, metadata,
      amount_total: Number(form['line_items[0][price_data][unit_amount]'] || 0),
    };
    stripe.sessions.set(id, session);
    return { body: session };
  }
  const m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(url.pathname);
  if (m && stripe.sessions.has(m[1])) return { body: stripe.sessions.get(m[1]) };
  return { status: 404, body: { error: { type: 'invalid_request_error', message: `No stand-in for ${url.pathname}` } } };
});

const app = await startLocalApp();
const browser = await launchBrowser();
const problems = [];

// A page wider than the screen means something is cut off or needs sideways
// scrolling, which on a phone usually hides the button people need.
const fitsScreen = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const bodyText = async (page) => (await page.locator('body').innerText()).replace(/\s+/g, ' ');
const subjects = (to) => out.emails.filter((m) => m.to.includes(to)).map((m) => m.subject);
// Mail goes out after the page has its answer, so give it a few seconds.
async function emailed(to, subject) {
  for (let i = 0; i < 50; i++) {
    if (subjects(to).some((s) => subject.test(s))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function run(size, n) {
  const { name, ...device } = size;
  const tag = `bf${n}-${Date.now().toString(36)}`;
  const biz = await seedBusiness(tag);
  // Each run gets its own address, so per-address limits left in the test
  // database by an earlier run never refuse this one.
  const address = `198.18.${10 + n}.${1 + Math.floor(Math.random() * 250)}`;
  const context = await browser.newContext({ ...device, extraHTTPHeaders: { 'x-forwarded-for': address } });
  // Stripe's hosted page, replaced by one with the two ways out of it.
  await context.route('https://checkout.stripe.com/**', (route) => {
    const session = stripe.sessions.get(new URL(route.request().url()).pathname.split('/').pop());
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><title>Stand-in checkout</title><a id="pay" href="${session?.success_url || ''}">Pay</a> <a id="back" href="${session?.cancel_url || ''}">Back</a>`,
    });
  });
  const page = await context.newPage();
  // The invoice link stops working once the invoice is paid, by design.
  const seen = watchPage(page, { expected: [/^\/api\/invoice-view\//] });

  // ── 1. Sign up ──
  console.log(`\n[${name} 1] a new owner signs up and confirms their email`);
  const newOwner = `${tag}-new@example.com`;
  await page.goto(`${app.url}/signup`, { waitUntil: 'networkidle' });
  assert(await fitsScreen(page), 'the sign-up page fits the screen');
  await page.getByLabel('Your name').fill('Jordan Rivers');
  await page.getByRole('textbox', { name: 'Email' }).fill(newOwner);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  const boxes = page.locator('input[type=checkbox]');
  for (let i = 0; i < 3; i++) await boxes.nth(i).check();
  const [signup] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/auth/signup')),
    page.getByRole('button', { name: /Create account/ }).click(),
  ]);
  assert(signup.status() === 202, `the form submits and the server accepts it (got ${signup.status()})`);
  await page.getByRole('button', { name: 'I have opened the link' }).waitFor();
  assert(true, 'the page asks them to open the link in their email');
  let row = (await sql`SELECT id, email_verified_at FROM users WHERE email = ${newOwner}`).rows[0];
  assert(row && !row.email_verified_at, 'the account exists and is not confirmed yet');
  const link = out.linkFor(newOwner, /\/verify-email\?token=/);
  assert(link && link.startsWith(app.url), 'a confirmation email went to that address with a link back to the site');
  await page.goto(link, { waitUntil: 'networkidle' });
  await page.waitForURL('**/onboarding');
  await page.getByText('Welcome, Jordan.').waitFor();
  assert(true, 'opening the link signs them in and starts set-up, greeting them by name');
  row = (await sql`SELECT u.email_verified_at, (SELECT COUNT(*)::int FROM workspaces w WHERE w.owner_id = u.id) AS spaces FROM users u WHERE u.email = ${newOwner}`).rows[0];
  assert(row.email_verified_at && row.spaces === 1, 'the account is confirmed and has exactly one business');
  assert(await fitsScreen(page), 'the first set-up step fits the screen');
  await context.clearCookies();

  // ── 2. Book ──
  console.log(`\n[${name} 2] a visitor books an appointment`);
  out.emails.length = 0;
  await page.goto(`${app.url}/book/${biz.slug}`, { waitUntil: 'networkidle' });
  assert(/Rivers Massage/.test(await bodyText(page)), 'the booking page shows the business');
  assert(await fitsScreen(page), 'the booking page fits the screen');
  const day = page.locator('button[aria-label*="times open"]').nth(3);
  const dayLabel = await day.getAttribute('aria-label');
  await day.click();
  await page.locator('button[aria-label^="10:00 am"]').click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByPlaceholder('Ana Beltrán').fill('Sam Okafor');
  await page.getByPlaceholder('you@email.com').fill(biz.clientEmail);
  await page.getByPlaceholder('(555) 123-4567').fill('4155550134');
  assert(await fitsScreen(page), 'the details form fits the screen');
  const [booked] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/calendar/public/') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Confirm booking' }).click(),
  ]);
  assert([200, 201].includes(booked.status()), `the booking is accepted (got ${booked.status()})`);
  await page.getByText("You're booked.").waitFor();
  assert(true, 'the page says they are booked');
  const bookings = (await sql`SELECT client_email, start_min, end_min, service_id, cancelled_at, to_char(date, 'FMDay, FMMonth FMDD') AS day FROM bookings WHERE workspace_id = ${biz.workspaceId}`).rows;
  assert(bookings.length === 1 && bookings[0].client_email === biz.clientEmail && bookings[0].start_min === 600 && bookings[0].end_min === 630
    && bookings[0].service_id === biz.serviceId && !bookings[0].cancelled_at, 'one booking is saved: that client, that service, 10:00 to 10:30');
  assert(dayLabel.startsWith(bookings[0].day), `it is on the day they picked (${bookings[0].day})`);
  assert(await emailed(biz.clientEmail, /^Booking confirmed/), `the client is emailed a confirmation (got: ${subjects(biz.clientEmail).join('; ') || 'nothing'})`);
  assert(await emailed(biz.ownerEmail, /^New booking/), 'the owner is emailed about the new booking');

  // ── 3. Pay ──
  console.log(`\n[${name} 3] a client pays an invoice by card`);
  out.emails.length = 0;
  const before = stripe.requests.length;
  await page.goto(`${app.url}/invoice/${biz.invoiceToken}`, { waitUntil: 'networkidle' });
  const invoiceText = await bodyText(page);
  assert(/INV-1001/.test(invoiceText) && /Total due \$120\.00/.test(invoiceText), 'the invoice page shows the number and the amount due');
  assert(await fitsScreen(page), 'the invoice page fits the screen');
  await page.getByRole('button', { name: 'Pay $120.00 with card' }).click();
  await page.waitForURL('https://checkout.stripe.com/**');
  const create = stripe.requests.slice(before).find((r) => r.method === 'POST' && r.path === '/v1/checkout/sessions');
  const session = [...stripe.sessions.values()].pop();
  assert(create && session.amount_total === 12000 && create.form.mode === 'payment', 'pressing Pay asks Stripe for a $120.00 one-off payment and sends the browser there');
  assert(create.headers['stripe-account'] === biz.stripeAccount, "the payment is created on that business's own Stripe account");
  assert(session.metadata.invoice_id === biz.invoiceId && session.metadata.workspace_id === biz.workspaceId, 'the payment is labelled with the invoice and the business');
  assert(String(session.success_url).startsWith(`${app.url}/invoice/${biz.invoiceToken}`), 'Stripe is told to send the client back to their invoice');
  let invoice = (await sql`SELECT status FROM invoices WHERE id = ${biz.invoiceId}`).rows[0];
  assert(invoice.status === 'sent', 'the invoice is not marked paid before any money moves');
  // The client pays on Stripe's page; Stripe sends them back.
  stripe.sessions.set(session.id, { ...session, status: 'complete', payment_status: 'paid', payment_intent: `pi_test_${n}` });
  await page.locator('#pay').click();
  await page.getByText('Payment received').waitFor();
  assert(true, 'back on the site, the page says the payment was received');
  invoice = (await sql`SELECT status, paid_at, stripe_session_id FROM invoices WHERE id = ${biz.invoiceId}`).rows[0];
  assert(invoice.status === 'paid' && invoice.paid_at && invoice.stripe_session_id === session.id, 'the invoice is marked paid against that Stripe payment');
  assert(await emailed(biz.clientEmail, /^Receipt: invoice INV-1001/), 'the client is emailed a receipt');

  // ── 4. Client portal ──
  console.log(`\n[${name} 4] the client signs in to their portal`);
  await page.goto(`${app.url}/signin`, { waitUntil: 'networkidle' });
  await page.locator('input[type=email]').fill(biz.clientEmail);
  await page.locator('input[type=password]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/me');
  await page.getByText(/Good (morning|afternoon|evening), Sam/).waitFor();
  assert(true, 'signing in lands on the client portal, not the owner app, and greets them');
  assert(await fitsScreen(page), 'the portal home fits the screen');
  await page.goto(`${app.url}/me/bookings`, { waitUntil: 'networkidle' });
  const bookingsText = await bodyText(page);
  assert(/Free Consultation/.test(bookingsText) && /Rivers Massage/.test(bookingsText), 'Bookings shows the appointment they just made');
  await page.goto(`${app.url}/me/invoices`, { waitUntil: 'networkidle' });
  const paymentsText = await bodyText(page);
  assert(/You're all paid up/.test(paymentsText) && /Invoice INV-1001/.test(paymentsText) && /\$120\.00/.test(paymentsText), 'Payments shows nothing left to pay and the receipt for the invoice');
  assert(await fitsScreen(page), 'the portal payments page fits the screen');

  for (const p of seen) problems.push(`${name}: ${p}`);
  await context.close();
}

try {
  let n = 0;
  for (const size of VIEWPORTS) await run(size, ++n);

  console.log('\n[5] nothing broke along the way');
  assert(problems.length === 0, `no script errors or unexpected console errors in any page${problems.length ? `: ${problems.slice(0, 5).join(' | ')}` : ''}`);
  assert(app.serverErrors.length === 0, `no request ended in a server error${app.serverErrors.length ? `: ${app.serverErrors.slice(0, 5).join(' | ')}` : ''}`);
  const hosts = [...new Set(out.calls.map((c) => c.host))].sort();
  assert(hosts.every((h) => ['api.resend.com', 'api.stripe.com'].includes(h)), `the server only tried to reach the email and payment services (${hosts.join(', ')})`);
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
