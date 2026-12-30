// Two caps on opening business accounts:
//   [1] one inbox, many spellings: what counts as the same inbox
//   [2] at most 3 business accounts per inbox in 30 days
//   [3] at most 10 business sign-ups a day from one network address
//   [4] Admin > New sign-ups shows both
//
// Run: node --import ./tests/bootstrap.mjs ./tests/signup-caps.test.mjs
import { readFileSync } from 'node:fs';

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
process.env.SUPER_ADMIN_EMAIL = `caps-ops-${S}@example.com`;
delete process.env.SIGNUP_IP_DAILY_MAX; delete process.env.SIGNUP_INBOX_MAX;

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession, OLDER_APP_CHECK_EMAIL_MESSAGE } = await import('../api/_lib/auth.js');
const { canonicalInbox, CANONICAL_INBOX_SQL } = await import('../api/_lib/emailCanonical.js');
const { ipDailyMax, inboxMax, IP_DAILY_MESSAGE, inboxAccountsLately } = await import('../api/_lib/signupCaps.js');
const { countRecent, recordAttempt } = await import('../api/_lib/rate-limit.js');
const { newSignups, flushSignupRefusals } = await import('../api/_lib/signupLog.js');
const { CURRENT_TERMS_VERSION: TV, CURRENT_PRIVACY_VERSION: PV } = await import('../api/_lib/legal.js');
const signupHandler = (await import('../api/auth/signup.js')).default;

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// Emails go to a stand-in that keeps them.
const mail = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) { try { mail.push(JSON.parse(init.body)); } catch { /* ignore */ } }
  return new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const mailTo = (addr) => mail.filter((m) => [].concat(m.to).includes(addr));

function mkRes() { return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } }; }
let ipN = 0;
const freshIp = () => `198.18.${Math.floor(++ipN / 200) + 7}.${(ipN % 200) + 1}`;
// Every sign-up is answered "check your email" and signs nobody in. With
// confirmFirst: false the request is made the way iPhone app versions up to
// 1.0.7 make it (their platform header, no flag): they are told the same
// thing in the words of a refused request (409).
async function signup(email, { mode = 'owner', ip = freshIp(), confirmFirst = true, cookie } = {}) {
  const req = { method: 'POST', url: '/test', query: {}, headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-real-ip': ip, ...(cookie ? { cookie } : {}), ...(confirmFirst ? {} : { 'x-client-platform': 'ios' }) },
    body: { email, password: 'Sup3r-long-passphrase!', name: 'Test Person', mode, acceptedTermsVersion: TV, acceptedPrivacyVersion: PV, acceptedAccountEmails: true, confirmFirst } };
  const res = mkRes(); res.req = req; await signupHandler(req, res); return res;
}
const made = (res) => res.statusCode === 202 && res.body?.checkEmail === true;
const exists = async (email) => (await sql`SELECT id, email_canonical, signup_role FROM users WHERE email = ${email}`).rows[0] || null;
const cleanup = [];
const g = (local, domain = 'gmail.com') => { const e = `${local}@${domain}`; cleanup.push(e); return e; };

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%'`;
  await sql`DELETE FROM signup_refusals`;

  console.log('\n[1] what counts as the same inbox');
  assert(canonicalInbox('Jane.Doe+ivy2@GoogleMail.com') === 'janedoe@gmail.com' && canonicalInbox('j.a.n.e.d.o.e@gmail.com') === 'janedoe@gmail.com' && canonicalInbox('janedoe+anything+else@gmail.com') === 'janedoe@gmail.com', 'Gmail: dots, anything after a plus sign, capitals and googlemail.com all lead to one inbox');
  assert(canonicalInbox('jane+test@studio.com') === 'jane@studio.com' && canonicalInbox('jane+1@outlook.com') === 'jane@outlook.com', 'other providers: anything after a plus sign is dropped');
  assert(canonicalInbox('jane.doe@studio.com') === 'jane.doe@studio.com' && canonicalInbox('jane.doe@outlook.com') !== canonicalInbox('janedoe@outlook.com'), 'but dots are kept outside Gmail, where they are different people');
  assert(canonicalInbox('jane@gmail.com') !== canonicalInbox('jane@outlook.com') && canonicalInbox('jane@gmail.com') !== canonicalInbox('janet@gmail.com'), 'different people stay different');
  assert(canonicalInbox('+tag@gmail.com') === '+tag@gmail.com' && canonicalInbox('...@gmail.com') === '...@gmail.com' && canonicalInbox('') === '' && canonicalInbox(null) === '' && canonicalInbox('no-at-sign') === 'no-at-sign', 'odd input is left as it is, never turned into something empty');
  assert(canonicalInbox(`jane+deleted-0b1c2d3e-aaaa-bbbb-cccc-000000000001@gmail.com`) === 'jane@gmail.com', 'an address freed by deleting an account still counts as the same inbox');
  // The same rule, as the database applies it to older accounts.
  const cases = ['Jane.Doe+ivy2@GoogleMail.com', 'j.a.n.e@gmail.com', 'jane+test@studio.com', 'jane.doe@studio.com', 'jane+1+2@outlook.com', 'plain@example.org', 'jane+deleted-0b1c2d3e@gmail.com'];
  const viaSql = (await sql.query(`SELECT email, ${CANONICAL_INBOX_SQL} AS c FROM unnest($1::text[]) AS t(email)`, [cases])).rows;
  assert(viaSql.every((r) => r.c === canonicalInbox(r.email)), 'the one-time fill-in for older accounts uses exactly the same rule');
  const schema = read('api/_lib/schema.js'); const mirror = read('api/_lib/schema.sql');
  const norm = (t) => t.replace(/\s+/g, ' ').trim();
  assert([schema, mirror].every((t) => /ALTER TABLE users ADD COLUMN IF NOT EXISTS email_canonical TEXT;/.test(t) && norm(t).includes(norm(`UPDATE users SET email_canonical = ${CANONICAL_INBOX_SQL} WHERE email_canonical IS NULL AND email LIKE '%@%';`))), 'that fill-in is in both copies of the schema, and only touches accounts that have none');

  console.log('\n[2] at most 3 business accounts per inbox in 30 days');
  assert(inboxMax() === 3 && ipDailyMax() === 10, 'the caps are 3 per inbox and 10 per network address a day unless changed in the server settings');
  const base = `capsjane${S}`;
  const spell = [g(base), g(`${base.slice(0, 4)}.${base.slice(4)}`), g(`${base}+shop`, 'googlemail.com'), g(`${base}+four`), g(`${base.slice(0, 2)}.${base.slice(2)}+five`)];
  let r1 = await signup(spell[0]); let r2 = await signup(spell[1]); let r3 = await signup(spell[2]);
  const rows3 = await Promise.all(spell.slice(0, 3).map(exists));
  assert(made(r1) && made(r2) && made(r3) && rows3.every((x) => x && x.email_canonical === `${base}@gmail.com`), 'three spellings of one Gmail inbox each get their own account, and all are recorded as the same inbox');
  mail.length = 0;
  const r4 = await signup(spell[3]);
  assert(r4.statusCode === 202 && r4.body.checkEmail === true && typeof r4.body.ticket === 'string' && !(await exists(spell[3])), 'a fourth is not made');
  assert(JSON.stringify(Object.keys(r4.body).sort()) === JSON.stringify(Object.keys(r3.body).sort()), 'and the person at the keyboard gets the same answer as for any sign-up, so nobody can use this to learn which inboxes have Ivy accounts');
  const told = mailTo(spell[3]);
  assert(told.length === 1 && told[0].subject === 'No new Ivy account was created' && /already has 3 Ivy accounts created in the last 30 days/.test(told[0].html) && /hello@joinivy\.ai/.test(told[0].html) && !/[–—]/.test(told[0].html.replace(/<style[\s\S]*?<\/style>/g, '')), 'the truth goes to the inbox: no new account was made, why, and how to get another if they really need one');
  mail.length = 0;
  await signup(spell[4]); await signup(g(`${base}+six`)); await signup(g(`${base}+seven`));
  assert(mail.filter((m) => m.subject === 'No new Ivy account was created').length === 1, 'that email goes out at most twice a day per inbox, so it cannot be used to pester anyone');
  // The older iPhone app used to be told "inbox_limit" on the screen. It
  // gets the answer every older-app sign-up gets, so it learns no more
  // than the website does; the truth is in the email above.
  mail.length = 0;
  const old = await signup(spell[3], { confirmFirst: false });
  assert(old.statusCode === 409 && old.body.code === 'confirm_email' && old.body.error === OLDER_APP_CHECK_EMAIL_MESSAGE && !/[–—]/.test(OLDER_APP_CHECK_EMAIL_MESSAGE) && !(await exists(spell[3])),
    `an older iPhone app over the cap is told to check its email, in plain words, and no account is made (${old.statusCode})`);
  assert(old.body.code !== 'inbox_limit' && old.body.details?.code !== 'inbox_limit' && !old.body.token && !old.headers['set-cookie'], 'never "inbox_limit", and no session');
  const oldFresh = await signup(g(`capsold${S}`), { confirmFirst: false });
  assert(JSON.stringify(oldFresh.body) === JSON.stringify(old.body) && oldFresh.statusCode === old.statusCode && !!(await exists(`capsold${S}@gmail.com`)),
    'letter for letter what it is told for an inbox under the cap (where the account is made)');
  assert(mail.filter((m) => m.subject === 'No new Ivy account was created').length === 0, 'and it does not get round the limit on how often the inbox is emailed about it');
  const cl = await signup(g(`${base}+client`), { mode: 'client' });
  assert(made(cl) && (await exists(`${base}+client@gmail.com`))?.signup_role === 'client', 'clients (a business\'s own customers) are not capped');
  const other = await signup(g(`${base}x`));
  assert(made(other) && !!(await exists(`${base}x@gmail.com`)), 'a different inbox is not affected');
  const dotsElsewhere = [g(`caps.dot${S}`, 'outlook.com'), g(`capsdot${S}`, 'outlook.com')];
  await signup(dotsElsewhere[0]); await signup(dotsElsewhere[1]);
  assert((await inboxAccountsLately(dotsElsewhere[0])).count === 1 && (await inboxAccountsLately(dotsElsewhere[1])).count === 1, 'outside Gmail, two addresses that differ by a dot are two inboxes');
  // Deleting and signing up again is the same trick.
  const firstId = rows3[0].id;
  await sql`UPDATE users SET deleted_at = NOW(), email = ${`${base}+deleted-${firstId}@gmail.com`} WHERE id = ${firstId}`;
  cleanup.push(`${base}+deleted-${firstId}@gmail.com`);
  const again = await signup(spell[0]);
  assert(again.statusCode === 202 && !(await exists(spell[0])), 'deleting an account and signing up again does not reset the count');
  // After 30 days the earlier ones no longer count.
  await sql`UPDATE users SET created_at = NOW() - INTERVAL '31 days' WHERE email_canonical = ${`${base}@gmail.com`} AND id <> ${rows3[1].id}`;
  const later = await signup(spell[3]);
  assert(made(later) && !!(await exists(spell[3])), 'accounts older than 30 days no longer count, so a new one can be made');
  // Switched off.
  process.env.SIGNUP_INBOX_MAX = '0';
  const off = [g(`capsoff${S}`), g(`capsoff${S}+1`), g(`capsoff${S}+2`), g(`capsoff${S}+3`), g(`capsoff${S}+4`)];
  for (const e of off) await signup(e);
  assert((await Promise.all(off.map(exists))).every(Boolean), 'set to 0 in the server settings, the inbox cap is off');
  process.env.SIGNUP_INBOX_MAX = 'nonsense';
  assert(inboxMax() === 3, 'a typo in the setting falls back to 3');
  delete process.env.SIGNUP_INBOX_MAX;
  // Finishing an unfinished sign-up with the same address is not "another account".
  const redo = g(`capsredo${S}`);
  await signup(redo); await signup(redo); await signup(redo); const fourthTry = await signup(redo);
  assert(made(fourthTry) && (await inboxAccountsLately(redo)).count === 1, 'someone who restarts their own unfinished sign-up several times is one account, not several');

  console.log('\n[3] at most 10 business sign-ups a day from one network address');
  const ip = '198.19.44.7';
  const dayKey = `signup:ip:day:${ip}`;
  const d1 = await signup(g(`capsday1${S}`), { ip });
  assert(made(d1) && (await countRecent(dayKey, 86400)).count === 1, 'each business sign-up is counted against its network address');
  await signup(g(`capsday1b${S}`, 'mailinator.com'), { ip });
  await signup('not-an-email', { ip });
  await signup(g(`capsdayc${S}`), { ip, mode: 'client' });
  assert((await countRecent(dayKey, 86400)).count === 1, 'refused attempts, mistakes and client sign-ups are not counted: only sign-ups that get as far as "check your email"');
  await signup(g(`capsday1${S}`), { ip });
  assert((await countRecent(dayKey, 86400)).count === 1, 'restarting the same unfinished sign-up is not counted twice');
  for (let i = 0; i < 8; i++) await recordAttempt(dayKey); // eight more made earlier today
  await sql`DELETE FROM rate_limits WHERE key = ${`signup:ip:${ip}`}`;
  const tenth = await signup(g(`capsday10${S}`), { ip });
  assert(made(tenth) && !!(await exists(`capsday10${S}@gmail.com`)) && (await countRecent(dayKey, 86400)).count === 10, 'the tenth account of the day from one address is made');
  await sql`DELETE FROM rate_limits WHERE key = ${`signup:ip:${ip}`}`;
  const eleventh = await signup(g(`capsday11${S}`), { ip });
  assert(eleventh.statusCode === 429 && eleventh.body.code === 'signup_daily_cap' && eleventh.body.error === IP_DAILY_MESSAGE && !(await exists(`capsday11${S}@gmail.com`)), 'the eleventh is turned away, and no account is made');
  assert(/try again tomorrow/.test(IP_DAILY_MESSAGE) && /hello@joinivy\.ai/.test(IP_DAILY_MESSAGE) && !/[–—]/.test(IP_DAILY_MESSAGE) && Number(eleventh.headers['retry-after']) > 3600, 'with a message that says what to do: try tomorrow, or write in to be set up');
  const elsewhere = await signup(g(`capsday11${S}`));
  assert(made(elsewhere), 'the same person from another network address is not affected');
  const clientThere = await signup(g(`capsdayclient${S}`), { ip, mode: 'client' });
  assert(made(clientThere), 'clients on that network address can still sign up (a studio\'s customers often share one)');
  // Yesterday's accounts do not count today.
  await sql`UPDATE rate_limits SET attempted_at = NOW() - INTERVAL '25 hours' WHERE key = ${dayKey}`;
  await sql`DELETE FROM rate_limits WHERE key = ${`signup:ip:${ip}`}`;
  const nextDay = await signup(g(`capsday12${S}`), { ip });
  assert(made(nextDay), 'a day later the address can open accounts again');
  // The setting.
  process.env.SIGNUP_IP_DAILY_MAX = '2';
  const ip2 = '198.19.44.8';
  await recordAttempt(`signup:ip:day:${ip2}`); await recordAttempt(`signup:ip:day:${ip2}`);
  const capped = await signup(g(`capsset${S}`), { ip: ip2 });
  process.env.SIGNUP_IP_DAILY_MAX = '0';
  const uncapped = await signup(g(`capsset${S}`), { ip: ip2 });
  delete process.env.SIGNUP_IP_DAILY_MAX;
  assert(capped.statusCode === 429 && made(uncapped), 'the daily cap can be changed, or switched off with 0, in the server settings');
  // The operator is never locked out of making accounts.
  const ops = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type) VALUES (${process.env.SUPER_ADMIN_EMAIL}, 'x', 'Ops', NOW(), 'super_admin') RETURNING id`).rows[0];
  cleanup.push(process.env.SUPER_ADMIN_EMAIL);
  const ip3 = '198.19.44.9';
  for (let i = 0; i < 10; i++) await recordAttempt(`signup:ip:day:${ip3}`);
  const byOps = await signup(g(`capsops${S}`), { ip: ip3, cookie: `ivy_session=${signSession(ops.id)}` });
  assert(made(byOps), 'the operator, signed in, is not held to the caps');
  const src = read('api/auth/signup.js');
  assert(src.indexOf('await takeDailySignupPlace(ip, emailKey') > src.indexOf('const blocked = await enforce(') && src.indexOf('await takeDailySignupPlace(ip, emailKey') < src.indexOf('const existing = await sql`SELECT id, email, name, deleted_at') && !/noteBusinessCreated|ipDailyCapReached/.test(src), 'the daily cap is checked, and the place taken, before Ivy looks at whether the address has an account, so it tells nobody anything about an address (tests/sec-signup-cap-oracle.test.mjs)');

  console.log('\n[4] Admin > New sign-ups');
  await flushSignupRefusals();
  const out = await newSignups({ days: 7, max: 100000 });
  const row = out.signups.find((x) => x.email === spell[1]);
  assert(row && row.sameInbox >= 2 && row.flags.some((f) => f.id === 'same_inbox' && /business accounts lead to the same inbox \(dots or a \+ in the address\)/.test(f.label)), `accounts that lead to one inbox are marked (${row?.sameInbox})`);
  const lone = out.signups.find((x) => x.email === `${base}x@gmail.com`);
  assert(lone && lone.sameInbox === 1 && !lone.flags.some((f) => f.id === 'same_inbox'), 'an inbox with one account is not marked');
  const turned = Object.fromEntries(out.turnedAway.map((t) => [t.id, t]));
  assert(turned.same_inbox?.count >= 4 && turned.same_inbox.label === 'One inbox opening several accounts' && turned.too_many?.count >= 2, `what the caps turned away is counted (${turned.same_inbox?.count} for the same inbox, ${turned.too_many?.count} for the network address)`);
  assert(/r\.sameInbox > 1 &&/.test(read('src/features/admin/NewSignupsTab.jsx')), 'the screen shows how many accounts share the inbox');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const e of cleanup) {
    const u = (await sql`SELECT id FROM users WHERE email = ${e}`.catch(() => ({ rows: [] }))).rows[0];
    if (!u) continue;
    await sql`DELETE FROM workspaces WHERE owner_id = ${u.id}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${u.id}`.catch(() => {});
  }
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%'`.catch(() => {});
  await sql`DELETE FROM signup_refusals`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
