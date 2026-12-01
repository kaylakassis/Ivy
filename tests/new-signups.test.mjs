// Sign-up spam, part two:
//   [1] an address that cannot receive mail is refused, and only when certain
//   [2] the sign-up form: refused in plain words, nothing created, nothing
//       sent; how long the form was open is kept
//   [3] Admin > New sign-ups: the list, what is marked, what was turned away
//   [4] operators only, and the screen
//
// Run: node --import ./tests/bootstrap.mjs ./tests/new-signups.test.mjs
import { readFileSync } from 'node:fs';

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
process.env.SUPER_ADMIN_EMAIL = `signups-ops-${S}@example.com`;

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { checkMailDomain, lookupMailDomain, mailDomainOf, resetMailDomainCache, UNDELIVERABLE_EMAIL_MESSAGE } = await import('../api/_lib/mailDomain.js');
const { newSignups, signupFlags, addressTag, noteSignupRefusal, flushSignupRefusals, REFUSALS } = await import('../api/_lib/signupLog.js');
const { issueFormToken } = await import('../api/_lib/humanCheck.js');
const { CURRENT_TERMS_VERSION: TV, CURRENT_PRIVACY_VERSION: PV } = await import('../api/_lib/legal.js');
const signupHandler = (await import('../api/auth/signup.js')).default;
const listHandler = (await import('../api/admin/new-signups.js')).default;

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// A stand-in for the name servers. `zone` maps a domain to what it has.
const dnsErr = (code) => Object.assign(new Error(code), { code });
function fakeDns(zone, calls = []) {
  const get = (kind) => async (domain) => {
    calls.push(`${kind}:${domain}`);
    const z = zone[domain];
    if (z === undefined) throw dnsErr('ENOTFOUND');
    if (z.fail) throw dnsErr(z.fail);
    if (z.hang) return new Promise(() => {});
    const v = z[kind];
    if (!v || !v.length) throw dnsErr('ENODATA');
    return v;
  };
  return { resolveMx: get('mx'), resolve4: get('a'), resolve6: get('aaaa'), calls };
}
const GMAIL = { mx: [{ exchange: 'gmail-smtp-in.l.google.com', priority: 5 }] };
const verdict = async (email, zone, extra = {}) => { resetMailDomainCache(); return (await checkMailDomain(email, { resolver: fakeDns({ 'gmail.com': GMAIL, ...zone }), force: true, ...extra })).verdict; };

function mkRes() { return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } }; }
let ipN = 0;
const req = ({ method = 'GET', body, cookie, query = {}, headers = {} } = {}) => ({ method, url: '/test', query, body, headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-real-ip': `203.0.113.${(++ipN % 200) + 1}`, ...(cookie ? { cookie } : {}), ...headers } });
const call = async (h, r) => { const res = mkRes(); res.req = r; await h(r, res); return res; };
const signupBody = (email, fields = {}) => ({ email, password: 'Sup3r-long-passphrase!', name: 'Test Person', mode: 'owner', acceptedTermsVersion: TV, acceptedPrivacyVersion: PV, acceptedAccountEmails: true, confirmFirst: true, ...fields });

const made = [];
async function mkUser(tag, { role = 'owner', ip = null, country = 'US', fillMs = 40000, verified = true, ago = '2 hours', superAdmin = false, deleted = false } = {}) {
  const email = superAdmin ? process.env.SUPER_ADMIN_EMAIL : `signups-${tag}-${S}@example.com`;
  const u = (await sql.query(
    `INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at, privacy_version, privacy_accepted_at, signup_country, signup_role, signup_fill_ms, created_at, user_type, deleted_at)
     VALUES ($1, 'x', $2, ${verified ? 'NOW()' : 'NULL'}, $3, NOW(), $4, NOW(), $5, $6, $7, NOW() - $8::interval, $9, ${deleted ? 'NOW()' : 'NULL'}) RETURNING id`,
    [email, `Person ${tag}`, TV, PV, country, role, fillMs, ago, superAdmin ? 'super_admin' : 'regular'])).rows[0];
  made.push(u.id);
  if (role === 'owner') await sql`INSERT INTO workspaces (owner_id, subscription_status, trial_ends_at) VALUES (${u.id}, 'incomplete', NULL)`;
  if (ip) await sql`INSERT INTO legal_acceptances (user_id, document, version, ip, user_agent, accepted_at) VALUES (${u.id}, 'terms', ${TV}, ${ip}, 'test', NOW() - INTERVAL '2 hours')`;
  return { id: u.id, email, cookie: `ivy_session=${signSession(u.id)}` };
}

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup:%'`;
  await sql`DELETE FROM signup_refusals`;

  console.log('\n[1] an address that cannot receive mail');
  assert(await verdict('a@studio.co', { 'studio.co': { mx: [{ exchange: 'mx.studio.co', priority: 10 }] } }) === 'yes', 'a domain with a mail server: fine');
  assert(await verdict('a@gone-studio.co', {}) === 'no', 'a domain that does not exist: cannot receive mail');
  assert(await verdict('a@parked.co', { 'parked.co': { mx: [{ exchange: '', priority: 0 }] } }) === 'no' && await verdict('a@parked.co', { 'parked.co': { mx: [{ exchange: '.', priority: 0 }] } }) === 'no', 'a domain that publishes "no mail here": cannot receive mail');
  assert(await verdict('a@tiny.co', { 'tiny.co': { a: ['192.0.2.10'] } }) === 'yes' && await verdict('a@tiny6.co', { 'tiny6.co': { aaaa: ['2001:db8::1'] } }) === 'yes', 'no mail server listed but the domain has an address of its own: fine (mail falls back to it)');
  assert(await verdict('a@empty.co', { 'empty.co': {} }) === 'no', 'a domain with nothing at all behind it: cannot receive mail');
  assert(await verdict('a@slow.co', { 'slow.co': { fail: 'ETIMEOUT' } }) === 'unknown' && await verdict('a@broken.co', { 'broken.co': { fail: 'ESERVFAIL' } }) === 'unknown' && await verdict('a@refused.co', { 'refused.co': { fail: 'ECONNREFUSED' } }) === 'unknown',
    'a lookup that fails or times out is "unknown", never "no"');
  resetMailDomainCache();
  const t0 = Date.now();
  const hung = (await checkMailDomain('a@hang.co', { resolver: fakeDns({ 'gmail.com': GMAIL, 'hang.co': { hang: true } }), force: true })).verdict;
  assert(hung === 'unknown' && Date.now() - t0 < 4500, `a lookup that never answers is given up on after about three seconds (${Date.now() - t0} ms)`);
  // The lookup itself is broken: everything "does not exist", gmail.com too.
  resetMailDomainCache();
  assert((await checkMailDomain('a@real-business.co', { resolver: fakeDns({}), force: true })).verdict === 'unknown', 'if even a domain everybody knows cannot be found, the lookup is broken: nobody is refused because of it');
  const calls = [];
  resetMailDomainCache();
  const known = await Promise.all(['gmail.com', 'outlook.com', 'yahoo.com', 'icloud.com', 'hotmail.com', 'proton.me', 'aol.com'].map((d) => checkMailDomain(`a@${d}`, { resolver: fakeDns({}, calls), force: true })));
  assert(known.every((k) => k.verdict === 'yes') && calls.length === 0, 'the big mail providers are accepted without any lookup');
  assert(await verdict('a@example.com', {}) === 'no' && await verdict('a@shop.test', {}) === 'no' && await verdict('a@x.invalid', {}) === 'no', 'names set aside for examples and testing never receive mail');
  assert(mailDomainOf('  Someone@Münchner-Studio.DE ') === 'xn--mnchner-studio-gsb.de' && mailDomainOf('no-at-sign') === '' && mailDomainOf('a@') === '', 'the domain is read from the address whatever its capitals, and names with accents are looked up in their plain form');
  resetMailDomainCache();
  const counted = [];
  const r1 = fakeDns({ 'gmail.com': GMAIL, 'studio.co': { mx: [{ exchange: 'mx.studio.co', priority: 10 }] } }, counted);
  await checkMailDomain('a@studio.co', { resolver: r1, force: true }); await checkMailDomain('b@studio.co', { resolver: r1, force: true });
  assert(counted.length === 1, 'a domain just looked up is not looked up again straight away');
  assert((await checkMailDomain('a@gone-studio.co', { resolver: fakeDns({}) })).verdict === 'skipped', 'switched off (as in the other test suites), nothing is checked');
  assert(await lookupMailDomain('x.co', fakeDns({ 'x.co': { mx: [{ exchange: 'mx.x.co', priority: 1 }] } })) === 'yes', 'the lookup can be used on its own');

  console.log('\n[2] the sign-up form');
  process.env.SIGNUP_MAIL_CHECK = 'on';
  process.env.SIGNUP_HUMAN_CHECK = 'on';
  const bad = `signups-typo-${S}@gmial-typo.invalid`;
  let r = await call(signupHandler, req({ method: 'POST', body: signupBody(bad, { formToken: issueFormToken(Date.now() - 30000) }) }));
  assert(r.statusCode === 400 && r.body.details?.code === 'undeliverable_email' && r.body.error === UNDELIVERABLE_EMAIL_MESSAGE, `an address that cannot receive mail is refused (${r.statusCode} ${r.body?.details?.code})`);
  assert(/check the spelling after the @/.test(UNDELIVERABLE_EMAIL_MESSAGE) && !/[–—]/.test(UNDELIVERABLE_EMAIL_MESSAGE) && !/MX|DNS|domain name system/i.test(UNDELIVERABLE_EMAIL_MESSAGE), 'in plain words that help someone who made a typo');
  assert((await sql`SELECT 1 FROM users WHERE email = ${bad}`).rows.length === 0, 'no account is made');
  r = await call(signupHandler, req({ method: 'POST', body: signupBody(bad, { mode: 'client', formToken: issueFormToken(Date.now() - 30000) }) }));
  assert(r.statusCode === 400 && r.body.details?.code === 'undeliverable_email', 'the same for a client sign-up: nobody can confirm an address that takes no mail');
  const good = `signups-real-${S}@gmail.com`;
  r = await call(signupHandler, req({ method: 'POST', headers: { 'x-vercel-ip-country': 'US' }, body: signupBody(good, { formToken: issueFormToken(Date.now() - 42000) }) }));
  const goodRow = (await sql`SELECT id, signup_fill_ms, signup_country FROM users WHERE email = ${good}`).rows[0];
  if (goodRow) made.push(goodRow.id);
  assert((r.statusCode === 200 || r.statusCode === 201 || r.statusCode === 202) && !!goodRow, `an ordinary address signs up as before (${r.statusCode} ${r.body?.error || ''})`);
  assert(goodRow?.signup_fill_ms >= 41000 && goodRow?.signup_fill_ms <= 46000, `how long the form was open is kept with the sign-up (${goodRow?.signup_fill_ms} ms)`);
  r = await call(signupHandler, req({ method: 'POST', body: signupBody(`signups-bot-${S}@gmail.com`) }));
  assert(r.statusCode === 400 && r.body.details?.code === 'human_check', 'a script is still refused before anything else');
  r = await call(signupHandler, req({ method: 'POST', body: signupBody(`signups-burner-${S}@mailinator.com`, { formToken: issueFormToken(Date.now() - 30000) }) }));
  assert(r.statusCode === 400 && r.body.details?.code === 'disposable_email', 'and a throwaway inbox still is');
  process.env.SIGNUP_HUMAN_CHECK = 'off';
  const app = `signups-app-${S}@gmail.com`;
  r = await call(signupHandler, req({ method: 'POST', body: signupBody(app) }));
  const appRow = (await sql`SELECT id, signup_fill_ms FROM users WHERE email = ${app}`).rows[0];
  if (appRow) made.push(appRow.id);
  assert(!!appRow && appRow.signup_fill_ms === null, 'a sign-up that does not say how long the form was open (an older iPhone app) is kept without one');
  process.env.SIGNUP_MAIL_CHECK = 'off';
  await flushSignupRefusals();
  const counts = Object.fromEntries((await sql`SELECT reason, n FROM signup_refusals WHERE day = CURRENT_DATE`).rows.map((x) => [x.reason, x.n]));
  assert(counts.undeliverable === 2 && counts.script === 1 && counts.throwaway === 1, `each attempt turned away is counted by reason (${JSON.stringify(counts)})`);
  const cols = (await sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'signup_refusals'`).rows.map((c) => c.column_name).sort().join(',');
  assert(cols === 'day,n,reason', 'only the number is kept for those: no address, no name, nothing about who');
  const src = read('api/auth/signup.js');
  assert(src.indexOf('const blocked = await enforce(') < src.indexOf('await checkMailDomain(emailKey)') && src.indexOf('await checkMailDomain(emailKey)') < src.indexOf('const existing = await sql`SELECT id, email, name, deleted_at'), 'the lookup comes after the sign-up limits (a flood cannot turn into lookups) and before anything is created or sent');
  assert(/if \(mail\.verdict === 'no'\) \{/.test(src) && /if \(mail\.verdict === 'unknown'\) await noteSignupRefusal\('check_unknown'\);/.test(src), 'only a certain "no" refuses; an unknown is let through and counted');

  console.log('\n[3] Admin > New sign-ups');
  const IP_A = `198.51.100.${Math.floor(Math.random() * 200) + 1}`; const IP_B = '198.51.100.250';
  const a1 = await mkUser('a1', { ip: IP_A }); await mkUser('a2', { ip: IP_A }); await mkUser('a3', { ip: IP_A, ago: '20 days' });
  await mkUser('a4gone', { ip: IP_A, deleted: true });
  const solo = await mkUser('solo', { ip: IP_B });
  const fast = await mkUser('fast', { fillMs: 2400, ip: '198.51.100.251' });
  const abroad = await mkUser('abroad', { country: 'NG', ip: '198.51.100.252' });
  const stale = await mkUser('stale', { verified: false, ago: '3 days', ip: '198.51.100.253' });
  const fresh = await mkUser('fresh', { verified: false, ago: '1 hour', ip: '198.51.100.254' });
  const c1 = await mkUser('c1', { role: 'client', ip: IP_A }); await mkUser('c2', { role: 'client', ip: IP_A });
  const ops = await mkUser('ops', { superAdmin: true, ip: IP_A });
  await noteSignupRefusal('too_many'); await noteSignupRefusal('check_unknown'); await noteSignupRefusal('not-a-reason'); await flushSignupRefusals();

  let out = await newSignups({ days: 7, max: 100000 });
  const by = (id) => out.signups.find((x) => x.id === id);
  const flagIds = (id) => (by(id)?.flags || []).map((f) => f.id).join(',');
  assert(by(a1.id)?.sameAddress === 4 && flagIds(a1.id) === 'same_address' && /4 business sign-ups from the same network address in 30 days/.test(by(a1.id).flags[0].label), `business sign-ups from one network address are counted together over 30 days, whatever period is shown (${by(a1.id)?.sameAddress})`);
  assert(by(solo.id)?.sameAddress === 1 && flagIds(solo.id) === '', 'an ordinary sign-up has nothing marked');
  assert(flagIds(fast.id) === 'fast' && /Form sent 2 seconds after the page opened/.test(by(fast.id).flags[0].label) && by(fast.id).fillSeconds === 2, 'a form sent within seconds of the page opening is marked');
  assert(flagIds(abroad.id) === 'outside_us' && by(abroad.id).country === 'NG', 'a sign-up from outside the US is marked');
  assert(flagIds(stale.id) === 'unconfirmed' && flagIds(fresh.id) === '' && by(fresh.id).confirmed === false, 'an email still not confirmed after a day is marked; one from an hour ago is not');
  assert(by(c1.id)?.kind === 'client' && by(c1.id).sameAddress === 2 && flagIds(c1.id) === '' && by(c1.id).plan === null, 'clients are counted apart from businesses, and several from one place is normal (a studio\'s own customers)');
  assert(!by(ops.id) && !out.signups.some((x) => /a4gone/.test(x.email)), 'the operator\'s own account and deleted accounts are not listed');
  assert(!out.signups.some((x) => /a3-/.test(x.email)) && (await newSignups({ days: 30, max: 100000 })).signups.some((x) => /a3-/.test(x.email)), 'the period chosen decides who is listed');
  const tag = by(a1.id).addressTag;
  assert(/^[0-9A-F]{6}$/.test(tag) && tag === addressTag(IP_A) && tag !== by(solo.id).addressTag && !JSON.stringify(out).includes(IP_A) && !JSON.stringify(out).includes('198.51.100.'), 'the network address itself is never shown: each one gets a short tag, the same for sign-ups from the same place');
  assert(by(a1.id).plan === 'No plan yet' && by(a1.id).kind === 'business', 'each business shows where its plan stands');
  assert(out.totals.all === out.signups.length + out.more && out.totals.flagged === out.signups.filter((x) => x.flags.length).length && out.totals.businesses + out.totals.clients === out.totals.all, 'the totals add up');
  const turned = Object.fromEntries(out.turnedAway.map((t) => [t.id, t.count]));
  assert(turned.undeliverable === 2 && turned.script === 1 && turned.throwaway === 1 && turned.too_many === 1 && out.turnedAwayTotal === 5 && out.turnedAway.length === REFUSALS.length, `what was turned away is shown by reason (${JSON.stringify(turned)})`);
  assert(out.mailCheckSkipped === 1, 'a lookup that could not be done is reported apart, so a lookup that never works is noticed');
  assert(signupFlags({ kind: 'business', fillMs: null, sameAddress: 0, country: null, confirmed: true, createdAt: new Date() }).length === 0, 'a sign-up with nothing recorded about it is not marked for that');
  assert((await newSignups({ days: 999 })).days === 7, 'an odd period falls back to seven days');
  const cut = await newSignups({ days: 30, max: 2 });
  assert(cut.signups.length < cut.totals.all && cut.more === cut.totals.all - cut.signups.length && [a1.id, fast.id, abroad.id, stale.id].every((id) => cut.signups.some((x) => x.id === id)), 'when a long list is cut to the newest, every sign-up worth a look is still on it');

  console.log('\n[4] operators only, and the screen');
  r = await call(listHandler, req({ cookie: a1.cookie, query: { days: '7' } }));
  assert(r.statusCode === 403 || r.statusCode === 401 || r.statusCode === 404, `a business owner cannot open the list (${r.statusCode})`);
  r = await call(listHandler, req({ query: { days: '7' } }));
  assert(r.statusCode === 401 || r.statusCode === 403 || r.statusCode === 404, `nor can someone signed out (${r.statusCode})`);
  r = await call(listHandler, req({ cookie: ops.cookie, query: { days: '7' } }));
  assert(r.statusCode === 200 && Array.isArray(r.body.signups) && /no-store/.test(r.headers['cache-control'] || ''), `the operator can, and it is never cached (${r.statusCode})`);
  r = await call(listHandler, req({ method: 'POST', cookie: ops.cookie, body: {} }));
  assert(r.statusCode === 405, 'it only reads: there is nothing to change through it');
  const admin = read('src/features/admin/AdminPage.jsx'); const tab = read('src/features/admin/NewSignupsTab.jsx');
  assert(/\{ id: 'signups',\s+label: 'New sign-ups'/.test(admin) && /\{tab === 'signups'\s+&& <NewSignupsTab labels=\{ONB_LABELS\}\/>\}/.test(admin), 'Admin has a "New sign-ups" tab');
  assert(/Turned away before an account was made/.test(tab) && /Worth a look/.test(tab) && /Form open for/.test(tab) && /from the same network address/.test(tab) && /data-signup-flag/.test(tab), 'the screen shows the country, how long the form was open, how many from the same address, what is marked and what was turned away');
  assert(!/api\.(post|put|patch|del)\(/.test(tab) && !/[–—]/.test(tab.replace(/\/\/.*$/gm, '')), 'the screen changes nothing, and has no dashes in what is read');
  const schema = read('api/_lib/schema.js'); const mirror = read('api/_lib/schema.sql');
  assert([schema, mirror].every((s) => /ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_fill_ms INTEGER;/.test(s) && /CREATE TABLE IF NOT EXISTS signup_refusals \(/.test(s)), 'the database additions are in both copies of the schema');
  assert(/process\.env\.SIGNUP_MAIL_CHECK \|\|= 'off';/.test(read('tests/bootstrap.mjs')), 'other test suites run with the lookup off (their addresses are @example.com)');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of made) {
    await sql`DELETE FROM workspaces WHERE owner_id = ${id}`.catch(() => {});
    await sql`DELETE FROM legal_acceptances WHERE user_id = ${id}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  await sql`DELETE FROM signup_refusals`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
