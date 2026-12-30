// A person's profile goes only to the businesses they chose to share it with.
//
// A business's client record is tied to a person's account by email: add a
// client with someone's address and, the next time that person opens their
// portal, the record is theirs. Their profile (phone, address, birthday,
// emergency contact, photo) was then saved to EVERY record tied to them.
// So any free account could type in a stranger's email and receive that
// stranger's details the next time they pressed Save. It also worked the
// other way: whatever the new business typed on its record showed up in the
// person's own profile form and was written to every business they use.
//
// Now a record a business created is listed in the person's profile as
// "not shared" until they share it. Nothing is written to it and nothing is
// read from it before that.
//
//   [1] Casey is a client of Glow Studio and keeps their details there
//   [2] THE HOLE: another business adds Casey's email; Casey saves their profile
//   [3] the other direction: that business's values in Casey's own form
//   [4] Casey can see it, share on purpose, and stop
//   [5] only their own records; records that were tied before this change
//   [6] the screen
//
// Run: node --import ./tests/bootstrap.mjs ./tests/portal-profile-sharing.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
process.env.APP_URL ||= 'https://www.joinivy.ai';

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { SCHEMA_SQL } = await import('../api/_lib/schema.js');
const meHandler = (await import('../api/me/index.js')).default;
const profileHandler = (await import('../api/me/profile.js')).default;
const clientsHandler = (await import('../api/clients/index.js')).default;
const clientHandler = (await import('../api/clients/[id].js')).default;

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
const hdrs = (userId) => ({
  host: 'www.joinivy.ai', origin: 'https://www.joinivy.ai', 'user-agent': 'ProfileTest/1.0',
  'x-forwarded-for': '198.18.30.1', 'content-type': 'application/json',
  ...(userId ? { cookie: `ivy_session=${signSession(userId)}` } : {}),
});
async function call(handler, { method = 'GET', userId, body, query = {} }) {
  const res = mkRes();
  await handler({ method, headers: hdrs(userId), query, body }, res);
  return res;
}

async function run() {
  await ensureSchemaApplied();
  const tag = `ps-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const mkUser = async (email, name) => (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${name}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const mkBusiness = async (label) => {
    const owner = await mkUser(`${tag}-${label}-owner@example.com`, `${label} Owner`);
    const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
      VALUES (${owner}, ${label}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
    await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${ws}, ${label}, ${`${tag}-${label.toLowerCase().replace(/\W+/g, '-')}`})`;
    return { owner, ws };
  };
  const record = async (id) => (await sql`
    SELECT phone, address, birth_month, birth_day, emergency_name, emergency_phone, user_id FROM clients WHERE id = ${id}`).rows[0];
  const addClient = async (biz, name, email) => {
    const r = await call(clientsHandler, { method: 'POST', userId: biz.owner, body: { name, email } });
    if (r.statusCode !== 201) throw new Error(`add client failed: ${r.statusCode} ${JSON.stringify(r.body)}`);
    return r.body.client.id;
  };
  const sharingOf = (r) => r.body?.profile?.sharing || [];

  const caseyEmail = `${tag}-casey@example.com`;
  const casey = await mkUser(caseyEmail, 'Casey Client');
  const glow = await mkBusiness('Glow Studio');
  const mallory = await mkBusiness('Totally Legit Spa');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[1] Casey is a client of Glow Studio and keeps their details there');
  const glowRecord = await addClient(glow, 'Casey Client', caseyEmail);
  await call(meHandler, { userId: casey });                      // Casey opens the portal
  assert((await record(glowRecord)).user_id === casey, 'the Glow Studio record is tied to Casey\'s account');
  let r = await call(profileHandler, { method: 'PATCH', userId: casey, body: { shareWith: [glowRecord] } });
  assert(r.statusCode === 200, `Casey chooses to share with Glow Studio (${r.statusCode} ${r.body?.error || ''})`);
  const mine = {
    name: 'Casey Client', phone: '+14155550142', address: '12 Private Lane, Hometown',
    birthday: '1990-04-12', emergencyContact: { name: 'Sam Client', phone: '+14155550199', relationship: 'Partner' },
  };
  r = await call(profileHandler, { method: 'PATCH', userId: casey, body: mine });
  assert(r.statusCode === 200, `Casey saves their details (${r.statusCode} ${r.body?.error || ''})`);
  let g = await record(glowRecord);
  assert(g.phone === mine.phone && g.address === mine.address && g.emergency_name === 'Sam Client', 'Glow Studio has them');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[2] the hole: a business Casey has never heard of adds Casey\'s email');
  const spyRecord = await addClient(mallory, 'C', caseyEmail);   // an ordinary "add client", free account
  await call(meHandler, { userId: casey });                      // Casey opens the portal as usual
  assert((await record(spyRecord)).user_id === casey, 'its record is now tied to Casey\'s account too');
  // Casey fixes a typo in their address and presses Save. The form sends everything.
  r = await call(profileHandler, { method: 'PATCH', userId: casey, body: { ...mine, address: '12 Private Lane, Hometown 94000' } });
  assert(r.statusCode === 200, 'Casey saves');
  let spy = await record(spyRecord);
  console.log(`      what the other business now holds about Casey: ${JSON.stringify({ phone: spy.phone, address: spy.address, birthday: spy.birth_month ? `${spy.birth_month}/${spy.birth_day}` : null, emergency: spy.emergency_name, emergencyPhone: spy.emergency_phone })}`);
  assert(spy.phone === null, `it did not receive Casey's phone (${spy.phone})`);
  assert(spy.address === null, `or address (${spy.address})`);
  assert(spy.birth_month === null && spy.emergency_name === null && spy.emergency_phone === null, 'or birthday, or emergency contact');
  r = await call(clientHandler, { userId: mallory.owner, query: { id: spyRecord } });
  assert(r.statusCode === 200 && !JSON.stringify(r.body).includes('Private Lane') && !JSON.stringify(r.body).includes('4155550142'),
    'nothing of Casey\'s shows when that business opens the record');
  g = await record(glowRecord);
  assert(g.address === '12 Private Lane, Hometown 94000', 'Glow Studio got the corrected address');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[3] the other direction: that business types its own values');
  r = await call(clientHandler, { method: 'PATCH', userId: mallory.owner, query: { id: spyRecord },
    body: { phone: '+19005550666', emergencyContact: { name: 'Call Me Instead', phone: '+19005550666', relationship: 'Friend' } } });
  assert(r.statusCode === 200, `the business edits its own record (${r.statusCode} ${r.body?.error || ''})`);
  r = await call(profileHandler, { userId: casey });
  console.log(`      what Casey's own profile form shows: ${JSON.stringify({ phone: r.body?.profile?.phone, emergency: r.body?.profile?.emergencyContact?.name })}`);
  assert(r.body?.profile?.phone === mine.phone, `Casey's form still shows Casey's phone (${r.body?.profile?.phone})`);
  assert(r.body?.profile?.emergencyContact?.name === 'Sam Client', `and Casey's emergency contact (${r.body?.profile?.emergencyContact?.name})`);
  // Casey saves again without noticing anything: whatever the form shows is sent.
  const shown = r.body.profile;
  await call(profileHandler, { method: 'PATCH', userId: casey, body: { name: shown.name, phone: shown.phone, address: shown.address } });
  g = await record(glowRecord);
  assert(g.phone === mine.phone && g.emergency_phone === '+14155550199', `Glow Studio still has Casey's real numbers (${g.phone}, ${g.emergency_phone})`);

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[4] Casey can see it, share on purpose, and stop');
  r = await call(profileHandler, { userId: casey });
  let list = sharingOf(r);
  const spyRow = list.find((x) => x.clientId === spyRecord);
  const glowRow = list.find((x) => x.clientId === glowRecord);
  assert(list.length === 2 && glowRow?.shared === true && glowRow?.businessName === 'Glow Studio', 'the profile lists Glow Studio as shared');
  assert(spyRow?.shared === false && spyRow?.businessName === 'Totally Legit Spa', `and the other business by name, as not shared (${JSON.stringify(spyRow)})`);
  r = await call(profileHandler, { method: 'PATCH', userId: casey, body: { shareWith: [spyRecord] } });
  spy = await record(spyRecord);
  assert(r.statusCode === 200 && sharingOf(r).find((x) => x.clientId === spyRecord)?.shared === true, 'Casey can share with it on purpose');
  assert(spy.phone === mine.phone && spy.address === '12 Private Lane, Hometown 94000' && spy.emergency_name === 'Sam Client',
    `sharing hands over Casey's own details, replacing what the business typed (${spy.phone}, ${spy.emergency_name})`);
  assert(r.body?.profile?.phone === mine.phone, 'and Casey\'s form is unchanged by it');
  r = await call(profileHandler, { method: 'PATCH', userId: casey, body: { stopSharingWith: [spyRecord] } });
  assert(r.statusCode === 200 && sharingOf(r).find((x) => x.clientId === spyRecord)?.shared === false, 'and stop');
  await call(profileHandler, { method: 'PATCH', userId: casey, body: { name: 'Casey Client', phone: '+14155550777', address: 'New Place 1' } });
  spy = await record(spyRecord);
  g = await record(glowRecord);
  assert(spy.phone === mine.phone && g.phone === '+14155550777', 'after stopping, a new phone goes to Glow Studio only');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[5] only their own records; records tied before this change');
  const stranger = await mkUser(`${tag}-stranger@example.com`, 'Stan Stranger');
  const stanRecord = await addClient(glow, 'Stan Stranger', `${tag}-stranger@example.com`);
  await call(meHandler, { userId: stranger });
  r = await call(profileHandler, { method: 'PATCH', userId: casey, body: { shareWith: [stanRecord] } });
  await call(profileHandler, { method: 'PATCH', userId: casey, body: { name: 'Casey Client', phone: '+14155550778', address: 'New Place 2' } });
  assert((await record(stanRecord)).phone === null, 'Casey cannot "share" into someone else\'s record');
  r = await call(profileHandler, { method: 'PATCH', userId: casey, body: { shareWith: 'everything' } });
  assert(r.statusCode === 400, `a malformed list is refused (${r.statusCode})`);
  // A record tied to an account before this existed (no link time recorded)
  // keeps working: the one-time step in the schema marks it shared. One tied
  // afterwards is not touched by that step, however often it runs.
  const backfill = SCHEMA_SQL.split(';').map((s) => s.trim()).find((s) => /^UPDATE clients SET profile_shared_at/.test(s.replace(/^(\s*--.*\n)+/g, '').trim()));
  assert(!!backfill, 'the schema has the one-time step for records tied before this change');
  if (backfill) {
    const old = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${glow.ws}, 'Old Link', ${`${tag}-old@example.com`}, 'active') RETURNING id`).rows[0].id;
    const oldUser = await mkUser(`${tag}-old@example.com`, 'Old Link');
    await sql`UPDATE clients SET user_id = ${oldUser} WHERE id = ${old}`;
    await sql`UPDATE clients SET user_linked_at = NULL WHERE id = ${old}`;   // as it looked before the column existed
    await sql`UPDATE clients SET profile_shared_at = NULL WHERE id = ${spyRecord}`;
    await sql.query(backfill);
    await sql.query(backfill);
    const o = (await sql`SELECT profile_shared_at, user_linked_at FROM clients WHERE id = ${old}`).rows[0];
    const s2 = (await sql`SELECT profile_shared_at FROM clients WHERE id = ${spyRecord}`).rows[0];
    assert(!!o.profile_shared_at && !!o.user_linked_at, 'a record tied before the change is marked shared');
    assert(s2.profile_shared_at === null, 'one tied after it stays not shared, however often the step runs');
  }
  // The same email under a different account: the choice does not carry over.
  let movedClean = false;
  try {
    await sql`UPDATE clients SET profile_shared_at = NOW() WHERE id = ${spyRecord}`;
    await sql`UPDATE clients SET user_id = ${stranger} WHERE id = ${spyRecord}`;
    movedClean = (await sql`SELECT profile_shared_at FROM clients WHERE id = ${spyRecord}`).rows[0].profile_shared_at === null;
  } catch { /* the column does not exist before the fix */ }
  assert(movedClean, 'a record that moves to another account starts as not shared');

  // Someone whose only business has not been shared with yet (a new client
  // who was added by email) can still fill in and keep their details.
  const noraEmail = `${tag}-nora@example.com`;
  const nora = await mkUser(noraEmail, 'Nora New');
  const noraRecord = await addClient(glow, 'Nora New', noraEmail);
  await call(meHandler, { userId: nora });
  r = await call(profileHandler, { method: 'PATCH', userId: nora, body: { name: 'Nora New', phone: '+14155550311', address: '5 Elm Road' } });
  r = await call(profileHandler, { userId: nora });
  assert(r.body?.profile?.phone === '+14155550311' && r.body?.profile?.address === '5 Elm Road', `their details are kept on their own account (${r.body?.profile?.phone})`);
  assert((await record(noraRecord)).phone === null, 'and the business has none of it yet');
  await call(profileHandler, { method: 'PATCH', userId: nora, body: { shareWith: [noraRecord] } });
  assert((await record(noraRecord)).phone === '+14155550311' && (await record(noraRecord)).address === '5 Elm Road', 'until they share, when it gets what they saved');
  // Once a person has saved, a business editing its own record does not
  // change what the person's form shows.
  await call(clientHandler, { method: 'PATCH', userId: glow.owner, query: { id: noraRecord }, body: { phone: '+14155550999' } });
  r = await call(profileHandler, { userId: nora });
  assert(r.body?.profile?.phone === '+14155550311', `a business's edit to its record does not rewrite the person's own profile (${r.body?.profile?.phone})`);
  // The form sends every field on each save. One the person did not change
  // must not undo a newer value the business has (a number given in person).
  await call(profileHandler, { method: 'PATCH', userId: nora, body: { name: 'Nora New', phone: '+14155550311', address: '6 Elm Road' } });
  const nr = await record(noraRecord);
  assert(nr.address === '6 Elm Road' && nr.phone === '+14155550999', `only what the person changed is sent on (address ${nr.address}, phone ${nr.phone})`);

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[6] the screen');
  const ui = fs.readFileSync(new URL('../src/features/client/ClientProfile.jsx', import.meta.url), 'utf8');
  assert(/shareWith/.test(ui) && /stopSharingWith/.test(ui) && /profile\.sharing/.test(ui), 'the profile page lists each business with Share / Stop sharing');
  assert(!/shared with every business you are a client of/.test(ui), 'and no longer says details go to every business');
  const copy = (ui.match(/>[^<>{}]{12,}</g) || []).join(' ');
  assert(!/[\u2013\u2014]/.test(copy), 'no em or en dashes in the page copy');

  await sql`DELETE FROM workspaces WHERE id = ANY(${[glow.ws, mallory.ws]}::uuid[])`.catch(() => {});
  await sql`DELETE FROM users WHERE email LIKE ${`${tag}-%`}`.catch(() => {});
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((e) => { console.error(e); process.exit(1); });
