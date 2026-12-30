// A very long "email" must not hold a server (security list item 4).
//   [1] the pattern is never run on more than 254 characters
//   [2] real addresses still pass, up to the longest valid one
//   [3] the public forms that check the address before any limit answer at once
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-email-length.test.mjs
import { validEmail } from '../api/_lib/auth.js';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import newsletter from '../api/newsletter.js';
import waitlistJoin from '../api/waitlist/join.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const HOST = 'www.joinivy.ai';
const mkRes = () => ({ statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } });
const timed = async (fn) => { const t = performance.now(); const out = await fn(); return { out, ms: performance.now() - t }; };
async function post(handler, body) {
  const req = { method: 'POST', url: '/api/x', query: {}, body, headers: { host: HOST, origin: `https://${HOST}`, 'x-real-ip': '203.0.113.77', 'content-type': 'application/json' } };
  const res = mkRes(); res.req = req;
  const { ms } = await timed(() => handler(req, res));
  return { res, ms };
}
// What the pattern is slowest on: it nearly matches all the way to the end,
// then fails, and tries again from every dot. Survives trim and lowercase.
const hostile = (n) => `a@${'a.'.repeat(n / 2)}@`;
const LIMIT_MS = 100;

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'newsletter:ip:203.0.113.77' OR key LIKE 'waitlist%203.0.113.77'`;

  console.log('\n[1] a long input is refused without running the pattern');
  for (const n of [20000, 80000]) {
    const { out, ms } = await timed(() => validEmail(hostile(n)));
    assert(out === false && ms < LIMIT_MS, `${n.toLocaleString('en-US')} characters: refused in ${ms.toFixed(1)} ms (limit ${LIMIT_MS} ms)`);
  }
  const quarterMb = await timed(() => validEmail(hostile(250000)));
  assert(quarterMb.out === false && quarterMb.ms < LIMIT_MS, `250,000 characters: refused in ${quarterMb.ms.toFixed(1)} ms`);

  console.log('\n[2] real addresses are unchanged');
  assert(validEmail('irene@example.com') && validEmail('a.b+c@sub.example.co.uk'), 'ordinary addresses pass');
  const longest = `${'a'.repeat(64)}@${'b'.repeat(185)}.com`;
  assert(longest.length === 254 && validEmail(longest) === true, 'the longest valid address (254 characters) passes');
  assert(validEmail(`x${longest}`) === false, 'one character more does not');
  assert(validEmail('no-at-sign') === false && validEmail('two@@example.com') === false && validEmail('sp ace@example.com') === false && validEmail(null) === false && validEmail(12) === false,
    'things that are not addresses are still refused');

  console.log('\n[3] the public forms answer at once');
  const n1 = await post(newsletter, { email: hostile(80000) });
  assert(n1.res.statusCode === 400 && n1.ms < LIMIT_MS, `newsletter: 400 in ${n1.ms.toFixed(1)} ms`);
  const w1 = await post(waitlistJoin, { email: hostile(80000), firstName: 'A', lastName: 'B' });
  assert(w1.res.statusCode === 400 && w1.ms < LIMIT_MS, `waitlist: 400 in ${w1.ms.toFixed(1)} ms`);
  const n2 = await post(newsletter, { email: `sec-len-${Date.now()}@example.com` });
  assert(n2.res.statusCode === 200, `newsletter still takes a real address (${n2.res.statusCode})`);
  await sql`DELETE FROM newsletter_subscribers WHERE email LIKE 'sec-len-%@example.com'`.catch(() => {});
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(() => {
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
