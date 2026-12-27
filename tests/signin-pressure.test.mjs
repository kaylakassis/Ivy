// Sign-in guessing from many addresses.
//
// The sign-in lock counted failures per network address. Two ways round it:
//
//   - IPv6. One customer is handed a /64: 18 billion billion addresses.
//     Sending every guess from a different one meant every count stayed at
//     one, so neither the lock on an email nor the lock on an address ever
//     fired. Failures are now counted per /64.
//   - Many machines. Guessing spread over thousands of addresses, a few
//     tries each, stayed under every limit. All failed sign-ins on the site
//     are now counted together, and when there are 40 in ten minutes the
//     limits tighten for everyone until the rate falls (signinPressure.js).
//
//   [1] which network an address belongs to
//   [2] IPv6: tries from different addresses in one /64 count together
//   [3] the site-wide count switches the tighter limits on and off
//   [4] under attack: three tries, six per address, slower answers
//   [5] under attack the right password still signs in
//   [6] the ordinary limits are unchanged when the site is quiet
//
// Run: node --import ./tests/bootstrap.mjs ./tests/signin-pressure.test.mjs
process.env.SIGNIN_PRESSURE = 'on';
import { readFileSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import { networkOfIp, loginFailKeys } from '../api/_lib/rate-limit.js';
import { signinLimits, noteFailedSignin, SITE_FAIL_KEY, PRESSURE_FAILURES, PRESSURE_WINDOW_SECONDS, NORMAL_LIMITS, PRESSURE_LIMITS } from '../api/_lib/signinPressure.js';
import loginHandler from '../api/auth/login.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PW = 'Correct-horse-battery-9!';
const hex = (n) => n.toString(16);
const rnd = () => Math.floor(Math.random() * 0xffff);
// A random /64 nobody else in this run uses, and addresses inside it.
const net64 = () => `2001:db8:${hex(rnd())}:${hex(rnd())}`;
const inNet = (net) => `${net}:${hex(rnd())}:${hex(rnd())}:${hex(rnd())}:${hex(rnd() + 1)}`;
const v4 = () => `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 240) + 10}`;
function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; }, writeHead(c) { this.statusCode = c; return this; } };
}
async function signIn(ip, email, password) {
  const r = mockRes();
  const started = Date.now();
  await loginHandler({ method: 'POST', url: '/api/auth/login', query: {}, body: { email, password },
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', 'x-real-ip': ip, 'user-agent': 'test' } }, r);
  r.ms = Date.now() - started;
  return r;
}
const created = [];
const hash = await hashPassword(PW);
async function mkUser(tag) {
  const email = `pressure-${tag}-${S}@example.com`;
  created.push((await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, ${hash}, 'Pressure Test', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id);
  return email;
}
const quiet = () => sql`DELETE FROM rate_limits WHERE key = ${SITE_FAIL_KEY}`;
const siteFailures = async (n, { minutesAgo = 0 } = {}) => sql`
  INSERT INTO rate_limits (key, attempted_at)
  SELECT ${SITE_FAIL_KEY}, NOW() - make_interval(mins => ${minutesAgo}) FROM generate_series(1, ${n})`;

await ensureSchemaApplied();
await quiet();

console.log('\n[1] which network an address belongs to');
const same = (a, b) => networkOfIp(a) === networkOfIp(b);
assert(networkOfIp('203.0.113.7') === '203.0.113.7' && !same('203.0.113.7', '203.0.113.8'), 'an IPv4 address is its own network');
assert(networkOfIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd') === '2001:db8:1:2::/64', 'an IPv6 address belongs to its /64');
assert(same('2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::1') && same('2001:db8:1:2::1', '2001:0db8:0001:0002:0000:0000:0000:0099') && same('2001:DB8:1:2::1', '2001:db8:1:2::2'), 'every way of writing an address in one /64 gives the same network');
assert(!same('2001:db8:1:2::1', '2001:db8:1:3::1') && !same('2001:db8:1:2::1', '2001:db8:2:2::1'), 'a neighbouring /64 is a different network');
assert(networkOfIp('::1') === '0:0:0:0::/64' && networkOfIp('fe80::1%eth0') === 'fe80:0:0:0::/64' && networkOfIp('2001:db8::') === '2001:db8:0:0::/64', 'short forms are expanded');
assert(networkOfIp('::ffff:203.0.113.7') === '203.0.113.7' && networkOfIp('::203.0.113.7') === '203.0.113.7', 'an IPv4 address written the IPv6 way is that IPv4 address');
assert(networkOfIp('unknown') === 'unknown' && networkOfIp('') === '' && networkOfIp(null) === '' && networkOfIp('1:2:3') === '1:2:3' && networkOfIp('zz::1') === 'zz::1' && networkOfIp('1::2::3') === '1::2::3' && networkOfIp('1:2:3:4:5:6:7:8:9') === '1:2:3:4:5:6:7:8:9', 'anything that is not an address is left alone');
const k = loginFailKeys('a@x.com', '2001:db8:1:2:aaaa::1');
assert(k.pairKey === 'login:pairfail:2001:db8:1:2::/64|a@x.com' && k.ipKey === 'login:ipfail:2001:db8:1:2::/64' && k.emailKey === 'login:emailfail:a@x.com', 'the sign-in counters are named by network');
const k4 = loginFailKeys('a@x.com', '203.0.113.7');
assert(k4.pairKey === 'login:pairfail:203.0.113.7|a@x.com' && k4.ipKey === 'login:ipfail:203.0.113.7', 'IPv4 counters are named exactly as before, so nothing in flight is reset');

console.log('\n[2] IPv6: one customer, many addresses');
const target = await mkUser('v6');
const netA = net64();
const tries = [];
for (let i = 0; i < 5; i++) tries.push(await signIn(inNet(netA), target, `wrong-${i}`));
assert(tries.slice(0, 4).every((r) => r.statusCode === 401) && tries[0].body.attemptsLeft === 4 && tries[3].body.attemptsLeft === 1, 'four wrong tries from four addresses in one /64 count down 4, 3, 2, 1');
assert(tries[4].statusCode === 429 && tries[4].body.locked === true, 'the fifth, from a fifth address, locks');
let r = await signIn(inNet(netA), target, PW);
assert(r.statusCode === 429, 'a sixth address in the same /64 is refused even with the right password');
r = await signIn(inNet(net64()), target, PW);
assert(r.statusCode === 200, 'the owner signs in from another network');
// One /64 guessing at many accounts: 20 failures, then the network is locked.
const netB = net64();
const spray = [];
for (let i = 0; i < 21; i++) spray.push(await signIn(inNet(netB), `nobody-${i}-${S}@example.com`, 'guess'));
assert(spray.slice(0, 20).every((x) => x.statusCode === 401) && spray[20].statusCode === 429, 'twenty wrong tries at twenty accounts from twenty addresses in one /64, and the 21st is locked');
r = await signIn(inNet(net64()), `nobody-x-${S}@example.com`, 'guess');
assert(r.statusCode === 401, 'another network is not affected');

console.log('\n[3] the site-wide count');
await quiet();
assert((await signinLimits()) === NORMAL_LIMITS, 'quiet site: the normal limits');
assert(NORMAL_LIMITS.pairMax === 5 && NORMAL_LIMITS.ipMax === 20 && NORMAL_LIMITS.emailSoft === 10 && NORMAL_LIMITS.softDelayMs === 2000 && NORMAL_LIMITS.missDelayMs === 0, 'which are what they were: 5 per email and address, 20 per address, slowed after 10');
assert(PRESSURE_LIMITS.pairMax === 3 && PRESSURE_LIMITS.ipMax === 6 && PRESSURE_LIMITS.emailSoft === 3 && PRESSURE_LIMITS.missDelayMs === 1500 && PRESSURE_FAILURES === 40 && PRESSURE_WINDOW_SECONDS === 600, 'under attack: 3, 6, slowed after 3, and 1.5 seconds before a wrong try is answered');
const before = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${SITE_FAIL_KEY}`).rows[0].n;
await signIn(v4(), `nobody-count-${S}@example.com`, 'guess');
await signIn(v4(), await mkUser('count'), 'wrong');
const after = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${SITE_FAIL_KEY}`).rows[0].n;
assert(after - before === 2, 'every failed sign-in is counted, whether or not the account exists');
const okUser = await mkUser('ok');
await signIn(v4(), okUser, PW);
assert((await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${SITE_FAIL_KEY}`).rows[0].n === after, 'a correct sign-in is not');
await quiet();
await siteFailures(39);
assert((await signinLimits()) === NORMAL_LIMITS, '39 failures in ten minutes: still normal');
await noteFailedSignin();
assert((await signinLimits()) === PRESSURE_LIMITS, 'the 40th switches the tighter limits on');
await quiet();
await siteFailures(500, { minutesAgo: 11 });
assert((await signinLimits()) === NORMAL_LIMITS, 'failures more than ten minutes old do not count, so it switches itself off');
await siteFailures(5000);
const t0 = Date.now();
assert((await signinLimits()) === PRESSURE_LIMITS && Date.now() - t0 < 500, 'thousands of failures are still a quick check');
process.env.SIGNIN_PRESSURE = 'off';
assert((await signinLimits()) === NORMAL_LIMITS, 'the switch the other test suites use turns it off');
process.env.SIGNIN_PRESSURE = 'on';
assert(/SIGNIN_PRESSURE \|\|= 'off'/.test(readFileSync(new URL('./bootstrap.mjs', import.meta.url), 'utf8')), 'and the test bootstrap sets it, so suites sharing a database cannot tighten each other');

console.log('\n[4] under attack');
await quiet();
await siteFailures(60);
const victim = await mkUser('victim');
const ipV = v4();
const a1 = await signIn(ipV, victim, 'wrong-1');
const a2 = await signIn(ipV, victim, 'wrong-2');
const a3 = await signIn(ipV, victim, 'wrong-3');
assert(a1.statusCode === 401 && a1.body.attemptsLeft === 2 && /2 attempts left/.test(a1.body.error), 'the first wrong try says 2 attempts left, not 4');
assert(a2.statusCode === 401 && a2.body.attemptsLeft === 1 && a3.statusCode === 429 && a3.body.locked === true, 'the third wrong try locks');
assert(a1.ms >= 1400 && a2.ms >= 1400, `a wrong try is answered about 1.5 seconds late (${a1.ms} ms, ${a2.ms} ms)`);
r = await signIn(ipV, victim, PW);
assert(r.statusCode === 429 && r.ms < 1000, 'the locked address is refused at once, with no wait');
// One address across many accounts: six, then locked.
const ipS = v4();
const s = [];
for (let i = 0; i < 7; i++) s.push(await signIn(ipS, `nobody-s${i}-${S}@example.com`, 'guess'));
assert(s.slice(0, 6).every((x) => x.statusCode === 401) && s[6].statusCode === 429, 'one address gets six wrong tries across accounts, not twenty');
// One email from many addresses: slowed from the fourth try on.
const many = await mkUser('many');
const m = [];
for (let i = 0; i < 4; i++) m.push(await signIn(v4(), many, 'wrong'));
assert(m.every((x) => x.statusCode === 401) && m[2].ms < 4000 && m[3].ms >= 5400, `an email tried from many addresses is slowed further from the fourth try (${m[2].ms} ms, then ${m[3].ms} ms)`);

console.log('\n[5] the right password still works under attack');
const owner = await mkUser('owner');
r = await signIn(v4(), owner, PW);
assert(r.statusCode === 200 && r.body?.user?.email === owner && r.ms < 1400, `a correct sign-in is not delayed or refused (${r.ms} ms)`);
const ipO = v4();
await signIn(ipO, owner, 'typo-1');
await signIn(ipO, owner, 'typo-2');
r = await signIn(ipO, owner, PW);
assert(r.statusCode === 200, 'two typos and then the right password signs in');
r = await signIn(ipO, owner, 'typo-3');
assert(r.statusCode === 401 && r.body.attemptsLeft === 2, 'and the count starts again after it');
// The owner whose email is being guessed at from elsewhere is slowed, never locked.
r = await signIn(v4(), many, PW);
assert(r.statusCode === 200, 'an owner whose email is under attack from other addresses still signs in from her own');

console.log('\n[6] a quiet site');
await quiet();
const calm = await mkUser('calm');
const ipC = v4();
const c = [];
for (let i = 0; i < 5; i++) c.push(await signIn(ipC, calm, `wrong-${i}`));
assert(c[0].body.attemptsLeft === 4 && c[3].body.attemptsLeft === 1 && c[4].statusCode === 429, 'five tries, counting down from 4, exactly as before');
assert(c.slice(0, 4).every((x) => x.ms < 1000), `and no added wait (${c.map((x) => x.ms).join(', ')} ms)`);

await quiet();
await sql`DELETE FROM rate_limits WHERE key LIKE ${'login:%' + S + '%'} OR key LIKE 'login:ipfail:2001:db8:%' OR key LIKE 'login:pairfail:2001:db8:%'`;
await sql`DELETE FROM users WHERE id = ANY(${created})`;
console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
