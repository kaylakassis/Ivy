// The day's cap on business sign-ups from one network address must say
// nothing about whether an email address already has an Ivy account.
//
// Sign-up answers "check your email" whatever was typed, and the truth goes
// to the inbox. The cap used to count only accounts really made, which gave
// the truth away another way: with the day one place short of full, a
// caller tried an address and then one more. Refused meant the address was
// new (an account was made and counted); accepted meant it already had an
// account (nothing was counted).
//
// Now every business sign-up that gets as far as "check your email" takes a
// place, once per email address, whatever is found behind the address.
//
//   [1] one below the cap, an existing address and a new one lead to the
//       same answer on the next request
//   [2] the other sign-ups that make no account count the same way
//   [3] a real person sending the same form again uses one place
//   [4] what is still not counted
//   [5] a burst of requests in the same instant cannot slip under the cap
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-signup-cap-oracle.test.mjs
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
process.env.SIGNUP_IP_DAILY_MAX = '3';
delete process.env.SIGNUP_INBOX_MAX;

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { OLDER_APP_CHECK_EMAIL_MESSAGE } = await import('../api/_lib/auth.js');
const { IP_DAILY_MESSAGE } = await import('../api/_lib/signupCaps.js');
const { countRecent, recordAttempt } = await import('../api/_lib/rate-limit.js');
const { CURRENT_TERMS_VERSION: TV, CURRENT_PRIVACY_VERSION: PV } = await import('../api/_lib/legal.js');
const signupHandler = (await import('../api/auth/signup.js')).default;

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };

globalThis.fetch = async () => new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });

function mkRes() { return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end() { return this; } }; }
let ipN = 0;
const freshIp = () => `198.18.${60 + Math.floor(++ipN / 200)}.${(ipN % 200) + 1}`;
// confirmFirst: false is the request as iPhone app versions up to 1.0.7
// make it (their platform header, no flag).
async function signup(email, { mode = 'owner', ip = freshIp(), confirmFirst = true } = {}) {
  const req = { method: 'POST', url: '/test', query: {}, headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-real-ip': ip, ...(confirmFirst ? {} : { 'x-client-platform': 'ios' }) },
    body: { email, password: 'Sup3r-long-passphrase!', name: 'Test Person', mode, acceptedTermsVersion: TV, acceptedPrivacyVersion: PV, acceptedAccountEmails: true, ...(confirmFirst ? { confirmFirst: true } : {}) } };
  const res = mkRes(); res.req = req; await signupHandler(req, res); return res;
}
const checkEmail = (res) => res.statusCode === 202 && res.body?.checkEmail === true && typeof res.body.ticket === 'string';
const capped = (res) => res.statusCode === 429 && res.body?.code === 'signup_daily_cap' && res.body.error === IP_DAILY_MESSAGE;
const account = async (email) => (await sql`SELECT id, confirm_required, email_verified_at FROM users WHERE email = ${email}`).rows[0] || null;
const cleanup = [];
// Lower case, as Ivy stores addresses.
const g = (local, domain = 'gmail.com') => { const e = `${local}${S}@${domain}`.toLowerCase(); cleanup.push(e); return e; };
const placesUsed = async (ip) => (await countRecent(`signup:ip:day:${ip}`, 86400)).count;
// The short-term limit (5 in 10 minutes) is not what is being tested.
const easeShortLimit = (ip) => sql`DELETE FROM rate_limits WHERE key = ${`signup:ip:${ip}`}`;
// An account that exists and is confirmed, made some other day somewhere else.
async function existingAccount(local) {
  const e = g(local);
  await sql`INSERT INTO users (email, password_hash, name, email_verified_at, confirm_required, signup_role, email_canonical) VALUES (${e}, 'x', 'Already Here', NOW() - INTERVAL '40 days', FALSE, 'owner', ${e})`;
  await sql`UPDATE users SET created_at = NOW() - INTERVAL '40 days' WHERE email = ${e}`;
  return e;
}
// A network address with the day one place short of full (cap 3: two used).
async function oneBelow(tag) {
  const ip = freshIp();
  const a = await signup(g(`orc${tag}a`), { ip }); const b = await signup(g(`orc${tag}b`), { ip });
  if (!checkEmail(a) || !checkEmail(b) || (await placesUsed(ip)) !== 2) throw new Error(`could not set up ${tag}: ${a.statusCode} ${b.statusCode} ${await placesUsed(ip)}`);
  return ip;
}

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'signup%'`;

  console.log('\n[1] one below the cap: an address with an account, and a new one');
  const taken = await existingAccount('orctaken');
  const ipA = await oneBelow('A');
  const probeTaken = await signup(taken, { ip: ipA });
  const nextA = g('orcAnext');
  const afterTaken = await signup(nextA, { ip: ipA });
  const ipB = await oneBelow('B');
  const fresh = g('orcBfresh');
  const probeFresh = await signup(fresh, { ip: ipB });
  const afterFresh = await signup(g('orcBnext'), { ip: ipB });
  assert(checkEmail(probeTaken) && checkEmail(probeFresh) && JSON.stringify(Object.keys(probeTaken.body).sort()) === JSON.stringify(Object.keys(probeFresh.body).sort()),
    'both are answered "check your email", in the same shape');
  assert(!!(await account(fresh)) && (await sql`SELECT COUNT(*)::int AS n FROM users WHERE email = ${taken}`).rows[0].n === 1, '(an account was made for the new address, and none for the one that had one)');
  assert(afterTaken.statusCode === afterFresh.statusCode && JSON.stringify(afterTaken.body) === JSON.stringify(afterFresh.body),
    `the request after it gets the same answer in both cases (after the taken address ${afterTaken.statusCode}, after the new one ${afterFresh.statusCode})`);
  assert(capped(afterTaken) && capped(afterFresh) && !(await account(nextA)), 'which is "too many today": trying an address that has an account uses a place, like any other');
  assert((await placesUsed(ipA)) === 3 && (await placesUsed(ipB)) === 3, 'both network addresses have used exactly their three places');

  console.log('\n[2] the other sign-ups that make no account');
  // An unfinished sign-up, started somewhere else, sent again from here.
  const unfinished = g('orcunfinished');
  await signup(unfinished);
  const ipC = await oneBelow('C');
  const redo = await signup(unfinished, { ip: ipC });
  const afterRedo = await signup(g('orcCnext'), { ip: ipC });
  assert(checkEmail(redo) && capped(afterRedo), `sending someone's unfinished sign-up again from another network uses a place (${afterRedo.statusCode})`);
  // An inbox that has had its three accounts this month.
  const inbox = `orcinbox${S}`;
  for (const local of [inbox, `${inbox}+a`, `${inbox}+b`]) { cleanup.push(`${local}@gmail.com`); await signup(`${local}@gmail.com`); }
  const ipD = await oneBelow('D');
  cleanup.push(`${inbox}+c@gmail.com`);
  const fourth = await signup(`${inbox}+c@gmail.com`, { ip: ipD });
  const afterFourth = await signup(g('orcDnext'), { ip: ipD });
  assert(checkEmail(fourth) && !(await account(`${inbox}+c@gmail.com`)) && capped(afterFourth), `so does an address whose inbox is at its own cap (${afterFourth.statusCode})`);
  // The same through the door iPhone app versions up to 1.0.7 use.
  const ipE = await oneBelow('E');
  const oldProbe = await signup(taken, { ip: ipE, confirmFirst: false });
  const afterOld = await signup(g('orcEnext'), { ip: ipE, confirmFirst: false });
  assert(oldProbe.statusCode === 409 && oldProbe.body.error === OLDER_APP_CHECK_EMAIL_MESSAGE && capped(afterOld), `and so does the older iPhone app trying an address that has an account (${afterOld.statusCode})`);

  console.log('\n[3] a real person sending the same form again');
  const ipF = freshIp();
  const mine = g('orcmine');
  const tries = [await signup(mine, { ip: ipF }), await signup(mine, { ip: ipF }), await signup(mine, { ip: ipF })];
  assert(tries.every(checkEmail) && (await placesUsed(ipF)) === 1, 'three tries with one address use one place, not three');
  await easeShortLimit(ipF);
  await signup(taken, { ip: ipF }); await signup(taken, { ip: ipF });
  assert((await placesUsed(ipF)) === 2, 'the same goes for an address that already has an account: one place however often it is tried');
  const upper = await signup(mine.toUpperCase(), { ip: ipF });
  assert(checkEmail(upper) && (await placesUsed(ipF)) === 2, 'capital letters do not make it a different address');
  await easeShortLimit(ipF);
  const third = await signup(g('orcFthird'), { ip: ipF });
  const again = await signup(mine, { ip: ipF });
  assert(checkEmail(third) && capped(again), 'once the day is full everyone is turned away, as before, an address tried earlier included');
  // The place is for the day, not for good.
  await sql`UPDATE rate_limits SET attempted_at = NOW() - INTERVAL '25 hours' WHERE key LIKE ${`signup:ip:%:${ipF}%`}`;
  await easeShortLimit(ipF);
  const nextDay = await signup(mine, { ip: ipF });
  assert(checkEmail(nextDay) && (await placesUsed(ipF)) === 1, 'a day later the address can sign up again, and the same email address takes a place again');
  const stored = (await sql`SELECT key FROM rate_limits WHERE key LIKE ${`signup:ip:seen:${ipF}:%`}`).rows;
  assert(stored.length >= 1 && stored.every((r) => !r.key.includes('@') && !r.key.toLowerCase().includes('orcmine')), 'the record of which addresses were tried holds a fingerprint, not the addresses');

  console.log('\n[4] what is still not counted');
  const ipG = freshIp();
  await signup(g('orcclient'), { ip: ipG, mode: 'client' });
  await signup(g('orcthrow', 'mailinator.com'), { ip: ipG });
  await signup('not-an-email', { ip: ipG });
  assert((await placesUsed(ipG)) === 0, 'client sign-ups, throwaway addresses and mistakes take no place: only sign-ups that get as far as "check your email"');
  await recordAttempt(`signup:ip:day:${ipG}`); await recordAttempt(`signup:ip:day:${ipG}`); await recordAttempt(`signup:ip:day:${ipG}`);
  await easeShortLimit(ipG);
  const refusedOne = g('orcGrefused');
  const r1 = await signup(refusedOne, { ip: ipG }); const r2 = await signup(refusedOne, { ip: ipG });
  assert(capped(r1) && capped(r2) && (await placesUsed(ipG)) === 3, 'being turned away does not use a place or lengthen the wait');
  await sql`UPDATE rate_limits SET attempted_at = NOW() - INTERVAL '25 hours' WHERE key = ${`signup:ip:day:${ipG}`}`;
  await easeShortLimit(ipG);
  const afterRefusal = await signup(refusedOne, { ip: ipG });
  assert(checkEmail(afterRefusal) && (await placesUsed(ipG)) === 1 && !!(await account(refusedOne)), 'and an address that was turned away is counted when it does get through');
  const clientAtCap = freshIp();
  for (let i = 0; i < 3; i++) await recordAttempt(`signup:ip:day:${clientAtCap}`);
  assert(checkEmail(await signup(g('orcclient2'), { ip: clientAtCap, mode: 'client' })), 'clients on a network address that is full can still sign up');
  process.env.SIGNUP_IP_DAILY_MAX = '0';
  const ipOff = freshIp();
  const off = []; for (let i = 0; i < 4; i++) off.push(await signup(g(`orcoff${i}`), { ip: ipOff }));
  process.env.SIGNUP_IP_DAILY_MAX = '3';
  assert(off.every(checkEmail), 'set to 0 in the server settings, the cap is off');

  console.log('\n[5] several requests in the same instant');
  const ipH = freshIp();
  await recordAttempt(`signup:ip:day:${ipH}`); await recordAttempt(`signup:ip:day:${ipH}`);
  const burst = [g('orcburst1'), g('orcburst2'), g('orcburst3')];
  const answers = await Promise.all(burst.map((e) => signup(e, { ip: ipH })));
  const through = answers.filter(checkEmail).length;
  const accounts = (await Promise.all(burst.map(account))).filter(Boolean).length;
  assert(through <= 1 && accounts === through && answers.every((a) => checkEmail(a) || capped(a)), `with one place left, three at once: at most one gets through (${through} did, ${accounts} accounts made)`);
  assert((await placesUsed(ipH)) === 2 + through, 'and the ones turned away left nothing behind');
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
