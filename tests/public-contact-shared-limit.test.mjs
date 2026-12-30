// One business's contact form cannot be switched off for everyone by a
// handful of addresses.
//
// The form had two limits: 10 messages an hour per address, and 60 an hour
// for the business as a whole. The second one REFUSED: six addresses
// sending ten messages each used it up, and for the rest of the hour every
// real visitor who tried to write to that business was turned away.
//
// The business's total is now only a signal. Past it the form is "busy":
// each single network gets a small allowance of its own at that business,
// and everyone else still gets through.
//
//   [1] six addresses use up the business's hour
//   [2] THE HOLE: a real visitor writes to the business after that
//   [3] the addresses that caused it are slowed, one by one
//   [4] another business is not affected by any of it
//
// Run: node --import ./tests/bootstrap.mjs ./tests/public-contact-shared-limit.test.mjs
import crypto from 'node:crypto';
process.env.APP_URL ||= 'https://www.joinivy.ai';

await import('./_lib/outbound.mjs');
const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { default: contactHandler, CONTACT_LIMITS } = await import('../api/calendar/public/contact.js');

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s; return this; },
  };
}
const tag = `pcs-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
// Addresses nobody else in the suite uses (a random /16 of the test range).
const A = 20 + crypto.randomInt(200), B = crypto.randomInt(250);
const addr = (n) => `198.${A}.${B}.${n}`;
let n = 0;
async function send(slug, ip) {
  n++;
  const res = mkRes();
  await contactHandler({
    method: 'POST', query: { slug },
    headers: { host: 'www.joinivy.ai', origin: 'https://www.joinivy.ai', 'user-agent': 'ContactLimitTest/1.0', 'x-forwarded-for': ip, 'content-type': 'application/json' },
    body: { name: `Visitor ${n}`, email: `${tag}-v${n}@example.com`, message: `Hello, message ${n}` },
  }, res);
  return res;
}
async function mkBusiness(label) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`${tag}-${label}@example.com`}, 'x', ${`${label} Owner`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  const slug = `${tag}-${label}`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${slug})`;
  return { uid, wid, slug };
}
const received = async (wid) => (await sql`SELECT COUNT(*)::int AS n FROM clients WHERE workspace_id = ${wid}`).rows[0].n;

async function run() {
  await ensureSchemaApplied();
  const biz = await mkBusiness('glow');
  const other = await mkBusiness('calm');
  // (The numbers as they were before the fix, when this file is run against older code.)
  const L = CONTACT_LIMITS || { perNet: 10, busyAt: 60, perNetWhenBusy: 2 };

  console.log('\n[1] six addresses use up the business\'s hour');
  let ok = 0;
  for (let a = 1; a <= 6; a++) {
    for (let i = 0; i < 10; i++) { if ((await send(biz.slug, addr(a))).statusCode === 200) ok++; }
  }
  assert(ok === 60, `sixty messages from six addresses all arrive (${ok})`);
  assert(await received(biz.wid) === 60, 'the business has sixty enquiries');
  assert(L.busyAt === 60 && L.perNet === 10, 'which is the business\'s hourly number, and each address\'s own');

  console.log('\n[2] THE HOLE: a real visitor writes to the business after that');
  let r = await send(biz.slug, addr(50));
  assert(r.statusCode === 200, `a visitor on a new address still gets through (${r.statusCode})`);
  r = await send(biz.slug, addr(51));
  assert(r.statusCode === 200, `and so does the next one (${r.statusCode})`);
  r = await send(biz.slug, addr(50));
  assert(r.statusCode === 200, `the first can even write a second time (${r.statusCode})`);
  assert(await received(biz.wid) === 63, 'their messages reached the business');

  console.log('\n[3] the addresses that caused it are slowed, one by one');
  r = await send(biz.slug, addr(1));
  assert(r.statusCode === 429, `an address that already sent its ten is refused (${r.statusCode})`);
  let third = await send(biz.slug, addr(50));
  assert(third.statusCode === 429 && Number(third.headers['retry-after']) > 0, `while the form is busy one address gets ${L.perNetWhenBusy} more, not a third (${third.statusCode})`);
  r = await send(biz.slug, addr(52));
  assert(r.statusCode === 200, `and that refusal is theirs alone: the next visitor is served (${r.statusCode})`);
  // The same connection on IPv6 hands out a whole /64: every address in it
  // is one visitor.
  const v6 = (h) => `2001:db8:${A.toString(16)}:${B.toString(16)}::${h}`;
  const first = await send(biz.slug, v6('1'));
  const second = await send(biz.slug, v6('2'));
  const more = await send(biz.slug, v6('3'));
  assert(first.statusCode === 200 && second.statusCode === 200 && more.statusCode === 429, `changing the last part of an IPv6 address does not start a new allowance (${first.statusCode} ${second.statusCode} ${more.statusCode})`);

  console.log('\n[4] another business is not affected by any of it');
  r = await send(other.slug, addr(60));
  assert(r.statusCode === 200 && await received(other.wid) === 1, `its form works as usual (${r.statusCode})`);
  let calm = 0;
  for (let i = 0; i < 5; i++) { if ((await send(other.slug, addr(61))).statusCode === 200) calm++; }
  assert(calm === 5, `and one visitor there can still send several messages (${calm})`);

  await sql`DELETE FROM rate_limits WHERE key LIKE ${`contact:%198.${A}.${B}.%`} OR key LIKE ${`contact:%${tag}%`} OR key LIKE ${`contact:%2001:db8:${A.toString(16)}:${B.toString(16)}%`}`;
  for (const b of [biz, other]) {
    await sql`DELETE FROM workspaces WHERE id = ${b.wid}`;
    await sql`DELETE FROM users WHERE id = ${b.uid}`;
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); console.log(`\nFAIL: ${pass} passed, ${fail + 1} failed`); process.exit(1); });
