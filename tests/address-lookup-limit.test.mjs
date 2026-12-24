// joinivy.ai/<name> does not say who has an account.
//
// The address look-up answered for any business that had a name, with no
// limit on how many names one visitor could try. Sign-up seeds the name
// from the person's own name, so the look-up confirmed, by name, people
// who had opened an account and never gone further (their booking page
// itself answers "not found"), and it could be walked through a list.
//
//   [1] an account that never started a trial or plan: "not found", the
//       same as a name nobody has; a live business and one whose plan
//       has ended (it has a page that says so) still answer
//   [2] one visitor can look up a limited number of names a minute; past
//       that everything is "not found", a real name included
//   [3] Ivy's own pages and malformed names do not use up the allowance,
//       and another visitor is not affected
//
// Run: node --import ./tests/bootstrap.mjs ./tests/address-lookup-limit.test.mjs
import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { resolveIvyAddress, addressNameRefusal } from '../api/_lib/ivyAddress.js';
import addressHandler, { ADDRESS_LOOKUPS_PER_MINUTE } from '../api/address/[name].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const ip = (n) => `203.0.${Math.floor(Math.random() * 200) + 20}.${n}`;

function mkRes() {
  return { statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } };
}
async function ask(name, { from, json = true } = {}) {
  const req = { method: 'GET', url: '/api/x', query: json ? { name, json: '1' } : { name }, headers: { host: 'localhost:3000', 'x-real-ip': from } };
  const res = mkRes(); res.req = req; await addressHandler(req, res);
  return { status: res.statusCode, headers: res.headers, data: json ? JSON.parse(res.body) : null, body: res.body };
}
const made = [];
async function mkBusiness(tag, slug, ws = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`all-${tag}-${S}@example.com`}, 'x', ${`${tag} Owner`}, NOW(), '2026-11-28', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, trial_ends_at)
    VALUES (${uid}, ${ws.status || 'inactive'}, ${ws.periodEnd || null}, ${ws.trialEnds || null}) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${tag} Studio`}, ${slug})
            ON CONFLICT (workspace_id) DO UPDATE SET slug = EXCLUDED.slug, biz_name = EXCLUDED.biz_name`;
  made.push({ uid, wid });
  return { uid, wid };
}

async function run() {
  await ensureSchemaApplied();
  const day = 864e5;
  const liveName = `live-${S}`, neverName = `jane-doe-${S}`, endedName = `ended-${S}`, trialName = `trial-${S}`;
  await mkBusiness('live', liveName, { status: 'active', periodEnd: new Date(Date.now() + 30 * day).toISOString() });
  const never = await mkBusiness('never', neverName);
  await mkBusiness('ended', endedName, { status: 'canceled', periodEnd: new Date(Date.now() - 30 * day).toISOString() });
  await mkBusiness('trial', trialName, { trialEnds: new Date(Date.now() + 5 * day).toISOString() });

  console.log('\n[1] who the look-up answers for');
  const a = ip(1);
  let r = await ask(liveName, { from: a });
  assert(r.status === 200 && r.data.found === true && r.data.path === `/book/${liveName}`, 'a live business: found, with its page');
  r = await ask(trialName, { from: a });
  assert(r.data.found === true, 'a business on its trial: found');
  r = await ask(endedName, { from: a });
  assert(r.data.found === true, 'a business whose plan has ended: found (its page says it is no longer available)');
  r = await ask(neverName, { from: a });
  const nobody = await ask(`nobody-at-all-${S}`, { from: a });
  assert(r.status === 200 && r.data.found === false, `an account that never started: not found (${JSON.stringify(r.data)})`);
  assert(JSON.stringify(r.data) === JSON.stringify(nobody.data) && r.status === nobody.status, 'exactly the answer a name nobody has gets');
  r = await ask(neverName, { from: a, json: false });
  assert(r.status !== 302 || r.headers.location === '/', 'and typing the address does not lead to a business page');
  r = await ask(liveName, { from: a, json: false });
  assert(r.status === 302 && r.headers.location === `/book/${liveName}`, 'typing a live business\'s address still goes to its page');
  // The name is still theirs: nobody else can take it, and the business is told its own address.
  assert((await resolveIvyAddress(neverName))?.workspaceId === never.wid, 'the name still belongs to that account');
  assert(/already taken/.test((await addressNameRefusal(neverName, made[0].wid)) || ''), 'and still cannot be taken by another business');
  // Once it starts a trial, the address works.
  const lateName = `late-${S}`;
  const late = await mkBusiness('late', lateName);
  await sql`UPDATE workspaces SET trial_ends_at = NOW() + INTERVAL '7 days' WHERE id = ${late.wid}`;
  r = await ask(lateName, { from: a });
  assert(r.data.found === true, 'an account that then starts its trial is found');

  console.log('\n[2] a limit on look-ups');
  assert(ADDRESS_LOOKUPS_PER_MINUTE >= 20 && ADDRESS_LOOKUPS_PER_MINUTE <= 120, `the allowance is ${ADDRESS_LOOKUPS_PER_MINUTE} names a minute for one visitor`);
  const b = ip(2);
  const statuses = [];
  for (let i = 0; i < ADDRESS_LOOKUPS_PER_MINUTE; i++) {
    // eslint-disable-next-line no-await-in-loop
    statuses.push((await ask(`guess-${i}-${S}`, { from: b })).status);
  }
  assert(statuses.every((s) => s === 200), `the first ${ADDRESS_LOOKUPS_PER_MINUTE} are answered`);
  r = await ask(`guess-over-${S}`, { from: b });
  assert(r.status === 429 && r.data.found === false && r.headers['retry-after'] === '60', `the next one is turned away (${r.status})`);
  assert(/no-store/.test(r.headers['cache-control'] || ''), 'and that answer is not cached for anyone else');
  r = await ask(liveName, { from: b });
  assert(r.status === 429 && r.data.found === false && r.data.path === undefined, 'a real name gets the same "not found" while the visitor is over the limit');
  assert(!/[—–]/.test(r.data.error || ''), 'no em or en dash in the message');
  r = await ask(liveName, { from: b, json: false });
  assert(r.status !== 302 || r.headers.location === '/', 'typing an address over the limit shows the normal app page, not the business');
  assert(r.status !== 429 && r.status !== 500, 'and never an error page');

  console.log('\n[3] what does not count, and who is not affected');
  r = await ask(liveName, { from: ip(3) });
  assert(r.status === 200 && r.data.found === true, 'another visitor is not affected');
  const c = ip(4);
  for (let i = 0; i < ADDRESS_LOOKUPS_PER_MINUTE + 10; i++) {
    // eslint-disable-next-line no-await-in-loop
    await ask(i % 2 ? 'dashboard' : '../../etc/passwd', { from: c });
  }
  r = await ask(liveName, { from: c });
  assert(r.status === 200 && r.data.found === true, 'Ivy\'s own pages and malformed names do not use up the allowance');
  const counted = (await sql`SELECT COUNT(*)::int AS n FROM rate_limits WHERE key = ${`address:ip:${c}`}`).rows[0].n;
  assert(counted === 1, `only the real look-up was counted (${counted})`);

  console.log('\n[4] source');
  const src = fs.readFileSync(new URL('../api/address/[name].js', import.meta.url), 'utf8');
  assert(/loadWorkspaceAccess\(/.test(src) && /!access\.active && !access\.everActive/.test(src), 'the rule is the booking page\'s own');

  await sql`DELETE FROM rate_limits WHERE key LIKE 'address:ip:203.0.%'`;
  for (const m of made) { await sql`DELETE FROM workspaces WHERE id = ${m.wid}`; await sql`DELETE FROM users WHERE id = ${m.uid}`; }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
