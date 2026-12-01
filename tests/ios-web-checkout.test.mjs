// iPhone app: Ivy's own web checkout first, Apple's in-app purchase second.
//   [1] what the paywall may offer, for every combination
//   [2] the server's switch, and "apple only" while web checkout is not set up
//   [3] a checkout started from the app comes back to the app
//   [4] back in the app: only a finished, live checkout changes anything
//   [5] the screens
//
// Stripe is a small in-process fake behind globalThis.fetch; the database
// is real. Run: node --import ./tests/bootstrap.mjs ./tests/ios-web-checkout.test.mjs
import { readFileSync } from 'node:fs';

process.env.STRIPE_SECRET_KEY = 'sk_test_ios_web';
process.env.IVY_STRIPE_PRICE_ID = 'price_weekly_test';
process.env.IVY_STRIPE_PRICE_ID_ANNUAL = 'price_annual_test';

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { iosCheckout, webCheckoutReady } = await import('../api/_lib/iosCheckout.js');
const { iosCheckoutChoice } = await import('../src/lib/iosCheckoutChoice.js');
const { isReservedName } = await import('../api/_lib/ivyAddress.js');
const checkoutHandler = (await import('../api/billing/checkout.js')).default;
const syncHandler = (await import('../api/billing/sync.js')).default;

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const TAG = `iosweb${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

// ── fake Stripe
const stripe = { sessions: new Map(), subs: new Map(), n: 0, created: [] };
const nowSec = () => Math.floor(Date.now() / 1000);
const json = (status, obj) => ({ ok: status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (!u.startsWith('https://api.stripe.com/v1')) return json(200, {});
  const method = opts.method || 'GET';
  const path = u.slice('https://api.stripe.com/v1'.length).split('?')[0];
  const form = new URLSearchParams(typeof opts.body === 'string' ? opts.body : '');
  let m;
  if (method === 'POST' && path === '/customers') return json(200, { id: `cus_${TAG}_${++stripe.n}`, email: form.get('email') });
  if (method === 'POST' && path === '/checkout/sessions') {
    const s = { id: `cs_${TAG}_${++stripe.n}`, object: 'checkout.session', status: 'open', mode: 'subscription', url: `https://checkout.stripe.test/${stripe.n}`,
      customer: form.get('customer'), metadata: { workspace_id: form.get('metadata[workspace_id]') }, success_url: form.get('success_url'), cancel_url: form.get('cancel_url'), subscription: null };
    stripe.sessions.set(s.id, s); stripe.created.push(s);
    return json(200, s);
  }
  if ((m = path.match(/^\/checkout\/sessions\/([^/]+)\/expire$/)) && method === 'POST') { const s = stripe.sessions.get(decodeURIComponent(m[1])); if (s) s.status = 'expired'; return json(200, s || {}); }
  if ((m = path.match(/^\/checkout\/sessions\/([^/]+)$/)) && method === 'GET') {
    const s = stripe.sessions.get(decodeURIComponent(m[1]));
    if (!s) return json(404, { error: { message: 'No such session', code: 'resource_missing' } });
    return json(200, { ...s, subscription: s.subscription ? stripe.subs.get(s.subscription) : null });
  }
  if (path === '/subscriptions' && method === 'GET') return json(200, { data: [] });
  if ((m = path.match(/^\/subscriptions\/([^/]+)$/))) {
    const sub = stripe.subs.get(decodeURIComponent(m[1]));
    return sub ? json(200, sub) : json(404, { error: { message: 'No such subscription', code: 'resource_missing' } });
  }
  return json(404, { error: { message: `no fake for ${method} ${path}` } });
};
function finish(sessionId, status = 'trialing') {
  const s = stripe.sessions.get(sessionId);
  const sub = { id: `sub_${TAG}_${++stripe.n}`, object: 'subscription', status, customer: s.customer, cancel_at_period_end: false, metadata: s.metadata,
    current_period_end: nowSec() + 7 * 86400, trial_end: status === 'trialing' ? nowSec() + 14 * 86400 : null, items: { data: [{ price: { unit_amount: 899, currency: 'usd', recurring: { interval: 'week' } } }] } };
  stripe.subs.set(sub.id, sub);
  s.status = 'complete'; s.subscription = sub.id;
  return sub;
}

// ── helpers
function mkRes() { return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } }; }
let ipN = 40;
const APP = { origin: 'capacitor://localhost', 'x-client-platform': 'ios' };
const WEB = { origin: 'http://localhost:3000' };
async function call(handler, owner, body, from) {
  const req = { method: 'POST', url: '/test', query: {}, body, headers: { host: 'localhost:3000', 'x-real-ip': `198.51.100.${++ipN}`, 'content-type': 'application/json', cookie: owner.cookie, ...from } };
  const res = mkRes(); res.req = req; await handler(req, res); return res;
}
const made = [];
async function mkOwner(tag, ws = {}) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`${tag}.${TAG}@example.com`}, 'x', 'Owner', NOW()) RETURNING id`;
  const w = await sql`INSERT INTO workspaces (owner_id, subscription_status, trial_ends_at, onboarded_at) VALUES (${u.rows[0].id}, 'incomplete', NULL, NOW()) RETURNING id`;
  const wid = w.rows[0].id;
  const cols = Object.keys(ws);
  if (cols.length) await sql.query(`UPDATE workspaces SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [wid, ...cols.map((c) => ws[c])]);
  made.push({ uid: u.rows[0].id, wid });
  return { userId: u.rows[0].id, wid, cookie: `ivy_session=${signSession(u.rows[0].id)}` };
}
const row = async (wid) => (await sql`SELECT subscription_status AS status, subscription_source AS source, stripe_subscription_id AS sub, billing_checkout_session_id AS session FROM workspaces WHERE id = ${wid}`).rows[0];

async function main() {
  await ensureSchemaApplied();

  console.log('\n[1] what the paywall may offer');
  const c = (o) => { const r = iosCheckoutChoice(o); return `${r.web ? 'web' : ''}${r.web && r.apple ? '+' : ''}${r.apple ? 'apple' : ''}` || 'nothing'; };
  assert(c({ ios: true, mode: 'web-first', storefronts: 'us', storefront: 'USA' }) === 'web+apple', 'United States, web first: the web checkout and Apple\'s purchase');
  assert(c({ ios: true, mode: 'web-only', storefronts: 'us', storefront: 'USA' }) === 'web', 'United States, web only: the web checkout alone');
  assert(c({ ios: true, mode: 'apple', storefronts: 'us', storefront: 'USA' }) === 'apple', 'switched to Apple: Apple\'s purchase alone');
  assert(c({ ios: true, mode: 'web-first', storefronts: 'us', storefront: 'GBR' }) === 'apple' && c({ ios: true, mode: 'web-only', storefronts: 'us', storefront: 'CAN' }) === 'apple', 'another country\'s App Store: never a web link, always Apple\'s purchase (even in web-only)');
  assert(c({ ios: true, mode: 'web-first', storefronts: 'us', storefront: null }) === 'apple' && c({ ios: true, mode: 'web-only', storefronts: 'us', storefront: '' }) === 'apple', 'a country that cannot be read counts as not the United States');
  assert(c({ ios: true, mode: 'web-first', storefronts: 'any', storefront: null }) === 'web+apple', 'with the "sold in the United States only" setting, the country is not needed');
  assert(c({ ios: true, mode: 'something-else', storefronts: 'any', storefront: 'USA' }) === 'apple' && c({ ios: true }) === 'apple', 'anything unknown ends in Apple\'s purchase');
  assert(c({ ios: false, mode: 'web-first', storefronts: 'any', storefront: 'USA' }) === 'nothing', 'off the iPhone app it does not apply');
  assert(c({ ios: true, mode: 'web-first', storefronts: 'us', storefront: 'us' }) === 'web+apple', 'the country code is read whatever its case or length');

  console.log('\n[2] the server\'s switch');
  const withEnv = (env, fn) => { const keep = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; if (env[k] == null) delete process.env[k]; else process.env[k] = env[k]; } try { return fn(); } finally { for (const k of Object.keys(env)) { if (keep[k] == null) delete process.env[k]; else process.env[k] = keep[k]; } } };
  assert(withEnv({ IOS_CHECKOUT_MODE: null, IOS_CHECKOUT_STOREFRONTS: null }, () => JSON.stringify(iosCheckout())) === '{"mode":"web-first","storefronts":"us"}', 'by default: web first, United States only');
  assert(withEnv({ IOS_CHECKOUT_MODE: 'apple' }, () => iosCheckout().mode) === 'apple' && withEnv({ IOS_CHECKOUT_MODE: 'WEB-ONLY ' }, () => iosCheckout().mode) === 'web-only' && withEnv({ IOS_CHECKOUT_MODE: 'nonsense' }, () => iosCheckout().mode) === 'web-first', 'the mode can be changed in the server settings; a typo falls back to the default');
  assert(withEnv({ IOS_CHECKOUT_STOREFRONTS: 'any' }, () => iosCheckout().storefronts) === 'any' && withEnv({ IOS_CHECKOUT_STOREFRONTS: 'everywhere' }, () => iosCheckout().storefronts) === 'us', 'only the exact word "any" lifts the United States check');
  assert(withEnv({ STRIPE_SECRET_KEY: null, IVY_STRIPE_SECRET: null, STRIPE_PLATFORM_SECRET: null, IOS_CHECKOUT_MODE: 'web-only' }, () => iosCheckout().mode + ':' + webCheckoutReady()) === 'apple:false'
    && withEnv({ IVY_STRIPE_PRICE_ID: null, IOS_CHECKOUT_MODE: 'web-first' }, () => iosCheckout().mode) === 'apple', 'while Ivy\'s own Stripe checkout is not set up, it is always Apple only: the app never offers a checkout that does not exist');
  assert(/const iosCheckout = iosCheckoutSettings\(\);/.test(read('api/me/index.js')) && /ivyAddress, iosCheckout,/.test(read('api/me/index.js')), 'the app is told the mode each time it loads, so a change needs no new build');

  console.log('\n[3] a checkout started from the app');
  const a = await mkOwner('app');
  let r = await call(checkoutHandler, a, { plan: 'monthly', shown: 'ios-paywall', returnTo: 'app' }, APP);
  let s = stripe.created.at(-1);
  assert(r.statusCode === 200 && /^https:\/\/checkout\.stripe\.test\//.test(r.body.url) && /\/app-return\?status=subscribed$/.test(s.success_url) && /\/app-return\?status=cancelled$/.test(s.cancel_url), `it returns to the page that sends people back into the app (${r.statusCode})`);
  assert(!/session_id|CHECKOUT_SESSION_ID/.test(s.success_url), 'and puts nothing about the checkout in that address');
  const consent = (await sql`SELECT version FROM legal_acceptances WHERE user_id = ${a.userId} AND document = 'auto_renewal'`).rows[0];
  assert(/:weekly:trial-14d:ios-paywall$/.test(consent?.version || ''), `the agreement to renew is recorded as given on the iPhone paywall (${consent?.version})`);
  const w = await mkOwner('web');
  r = await call(checkoutHandler, w, { plan: 'monthly', shown: 'paywall', returnTo: 'app' }, WEB);
  s = stripe.created.at(-1);
  assert(r.statusCode === 200 && /\/\?subscribed=1&session_id=\{CHECKOUT_SESSION_ID\}$/.test(s.success_url), 'a browser cannot ask for the app\'s return page: the website\'s checkout returns to the website as before');
  r = await call(checkoutHandler, w, { plan: 'monthly', shown: 'paywall' }, WEB);
  assert(stripe.created.at(-1).id === s.id || /subscribed=1/.test(stripe.created.at(-1).success_url), 'and the website\'s own checkout is unchanged');
  const both = await mkOwner('both');
  await call(checkoutHandler, both, { plan: 'monthly', shown: 'paywall' }, WEB);
  const first = stripe.created.at(-1);
  await call(checkoutHandler, both, { plan: 'monthly', shown: 'ios-paywall', returnTo: 'app' }, APP);
  const second = stripe.created.at(-1);
  assert(first.id !== second.id && /app-return/.test(second.success_url) && first.status === 'expired', 'someone who started on the website and then in the app gets a fresh checkout that returns to the app, and the first one is closed');

  console.log('\n[4] back in the app');
  r = await call(syncHandler, a, { latestCheckout: true }, APP);
  assert(r.statusCode === 200 && r.body.synced === false && (await row(a.wid)).status === 'incomplete', 'a checkout that was opened but not finished changes nothing');
  const sub = finish((await row(a.wid)).session, 'trialing');
  r = await call(syncHandler, a, { latestCheckout: true }, APP);
  let now = await row(a.wid);
  assert(r.statusCode === 200 && now.status === 'trialing' && now.source === 'stripe' && now.sub === sub.id, `a finished checkout unlocks the app without waiting for anything else (${JSON.stringify(r.body).slice(0, 80)})`);
  const none = await mkOwner('none');
  r = await call(syncHandler, none, { latestCheckout: true }, APP);
  assert(r.statusCode === 200 && r.body.synced === false && /no checkout started/.test(r.body.reason), 'someone who never started a checkout: nothing to do');
  // An Apple subscriber with an old web checkout whose plan ended long ago.
  const apple = await mkOwner('apple');
  await call(checkoutHandler, apple, { plan: 'monthly', shown: 'ios-paywall', returnTo: 'app' }, APP);
  const oldSession = (await row(apple.wid)).session;
  finish(oldSession, 'canceled');
  await sql`UPDATE workspaces SET subscription_status = 'active', subscription_source = 'apple', subscription_period_end = NOW() + INTERVAL '20 days', stripe_subscription_id = NULL WHERE id = ${apple.wid}`;
  r = await call(syncHandler, apple, { latestCheckout: true }, APP);
  now = await row(apple.wid);
  assert(r.body.synced === false && /not finished/.test(r.body.reason) && now.status === 'active' && now.source === 'apple' && now.sub === null, 'an old web checkout whose plan has ended can never overwrite a live Apple subscription');
  const other = await mkOwner('other');
  await sql`UPDATE workspaces SET billing_checkout_session_id = ${(await row(a.wid)).session} WHERE id = ${other.wid}`;
  r = await call(syncHandler, other, { latestCheckout: true }, APP);
  assert(r.statusCode === 400 && (await row(other.wid)).status === 'incomplete', 'a checkout that belongs to another business is refused');

  console.log('\n[5] the screens');
  const paywall = read('src/features/billing/Paywall.jsx');
  assert(/if \(isIos\(\) && !\(iosPay\.web && via !== 'apple'\)\) \{/.test(paywall) && /fromApp \? await openWebCheckout\(\{ plan \}\) : await api\.post\('\/billing\/checkout', \{ plan, shown: 'paywall' \}\)/.test(paywall),
    'on the iPhone the main button opens the web checkout when it is offered, and Apple\'s purchase otherwise');
  assert(/isIos\(\) && iosPay\.web && iosPay\.apple && \(\s*<button type="button" onClick=\{\(\) => subscribe\('apple'\)\}[^>]*data-apple-option/.test(paywall) && /Or subscribe with Apple/.test(paywall), '"Or subscribe with Apple" sits underneath whenever both are offered');
  assert(/Restore purchases/.test(paywall) && /isIos\(\) && \(\s*<>\s*<button onClick=\{restorePurchases\}/.test(paywall), 'Restore purchases is still on the iPhone paywall');
  assert(/appStateChange/.test(paywall) && /visibilitychange/.test(paywall) && /data-web-checkout-check/.test(paywall) && /I finished checkout/.test(paywall), 'coming back to the app checks the checkout by itself, with a button to check again');
  assert(/disabled=\{busy != null \|\| !iosPay\.ready\}/.test(paywall), 'the main button waits until the app knows which to offer');
  assert(/Checkout opens in your browser, outside the app\./.test(paywall) && /isNative\(\) && isIos\(\) && !iosPay\.web \? ' your Apple ID subscriptions' : ' Account'/.test(paywall) && /\(!\(isNative\(\) && isIos\(\)\) \|\| iosPay\.web\) && \(\s*<span data-first-charge>/.test(paywall),
    'the wording says where checkout happens, where to cancel, and the date of the first charge');
  // The phone card: short enough to fit one iPhone screen, nothing dropped.
  const perks = (name) => [...paywall.slice(paywall.indexOf(`const ${name} = [`), paywall.indexOf('];', paywall.indexOf(`const ${name} = [`))).matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const full = perks('PERKS').join(' | ').toLowerCase(); const short = perks('PERKS_SHORT');
  assert(short.length === 3 && short.every((line) => line.toLowerCase().split(/,| and | plus /).map((w) => w.trim().replace(/^unlimited /, '').replace(/^client /, '')).filter(Boolean).every((w) => full.includes(w.replace(/s$/, '')))), `the three short lines only name things in the full list (${short.join(' / ')})`);
  assert(/\(compact && !allPerks \? PERKS_SHORT : PERKS\)\.map/.test(paywall) && /data-paywall-all-perks/.test(paywall) && /\{allPerks \? 'Show less' : 'See everything included'\}/.test(paywall), 'the full list is one tap away on the phone card');
  const terms = paywall.slice(paywall.indexOf('<div data-plan-terms'), paywall.indexOf('Abandoned-cart win-back', paywall.indexOf('<div data-plan-terms')));
  assert(/\{!compact && <div style=\{\{ display: 'flex', alignItems: 'baseline', gap: 8 \}\}>/.test(terms) && !/compact &&[^\n]*Auto-renews/.test(terms) && /Auto-renews \{plan === 'annual' \? 'every year' : 'every week'\} until cancelled/.test(terms) && /href="\/terms"/.test(terms) && /href="\/privacy"/.test(terms) && /data-first-charge/.test(terms),
    'on the phone card the repeated price row goes, but the price sentence, auto-renewal, where to cancel, the charge date and both legal links always show');
  assert(/minHeight: 40 \}\}>\s*Or subscribe with Apple/.test(paywall) && !/minHeight: 0/.test(paywall), 'the smaller buttons keep a size a thumb can hit');
  const lib = read('src/lib/iosCheckout.js'); const native = read('src/lib/native.js'); const iap = read('src/lib/iap.js');
  assert(/returnTo: 'app'/.test(lib) && /openInSystemBrowser\(r\.url\)/.test(lib) && /export function openInSystemBrowser\(url\) \{\s*window\.location\.href = url;\s*\}/.test(native), 'the checkout opens in the phone\'s own browser, out of the app, not in the in-app sheet');
  assert(/setTimeout\(\(\) => \{ if \(live\) setReady\(true\); \}, 2500\)/.test(lib) && /export async function getIapStorefront/.test(iap) && /catch \{\s*return null;/.test(iap.slice(iap.indexOf('export async function getIapStorefront'))), 'reading the App Store country can never hold the paywall up or break it');
  const account = read('src/features/account/AccountPage.jsx');
  assert(/if \(isNative\(\) && isIos\(\)\) \{\s*const r = await openWebCheckout\(\{ plan: 'monthly' \}\);/.test(account) && /\(!\(isNative\(\) && isIos\(\)\) \|\| iosPay\.web\) && \(\s*<button className="btn btn-primary" onClick=\{subscribeNow\}/.test(account) && /if \(isNative\(\) && isIos\(\)\) \{ openInSystemBrowser\(r\.url\);/.test(account),
    'the Account page follows the same rule: on the iPhone, checkout and plan management open in the browser, never inside the app');
  const ret = read('src/features/billing/AppReturnPage.jsx');
  assert(/path="\/app-return"\s+element=\{<AppReturnPage \/>\}/.test(read('src/App.jsx')) && /href="ivy:\/\/dashboard"/.test(ret) && /Nothing was charged/.test(ret) && !/api\.|fetch\(/.test(ret), 'the return page says what happened, opens the app, and asks the server for nothing');
  assert(isReservedName('app-return') && /Disallow: \/app-return/.test(read('public/robots.txt')), 'no business can take its address, and search engines are told to skip it');
  for (const f of ['src/features/billing/AppReturnPage.jsx', 'src/lib/iosCheckout.js']) assert(!/[–—]/.test(read(f).replace(/\/\/.*$/gm, '')), `${f.split('/').pop()}: no dashes in what people read`);
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const { uid, wid } of made) {
    await sql`DELETE FROM workspaces WHERE id = ${wid}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
