// The email on a client record decides who sees that record in the client
// portal: its invoices, documents, bookings and messages.
//
// A helper allowed to edit clients could set a client's email to anything
// (it was not even checked to be an email). The portal links records to
// accounts by email and used to re-link records that were already claimed,
// so a helper who put their own address on a client took that client's
// portal identity. An owner's typo did the same for a stranger.
//
//   [1] a helper cannot change a client's email (and can still edit the rest)
//   [2] the address is checked
//   [3] the portal never takes a record from a live account
//   [4] an owner correcting the address moves the record properly
//   [5] someone who closed their account and came back gets their records
//   [6] the assistant follows the same rules
//   [7] the helper's edit form
//
// Run: node --import ./tests/bootstrap.mjs ./tests/client-email-portal-link.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);

import { readFileSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { myClientIds } from '../api/_lib/clientPortal.js';
import { runApprovedTool } from '../api/_lib/ivyTools.js';
import clientsHandler from '../api/clients/index.js';
import clientById from '../api/clients/[id].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 'em' }), text: async () => '{}' });

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { if (s !== undefined) { try { this.body = JSON.parse(s); } catch { this.body = s; } } return this; },
  };
}
let ipN = 0;
function req({ method = 'GET', body = {}, query = {}, cookie, headers = {} } = {}) {
  ipN++;
  return { method, url: '/test', query, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-forwarded-for': `198.51.104.${(ipN % 200) + 10}`, ...(cookie ? { cookie } : {}), ...headers } };
}
const call = async (h, o) => { const r = mockRes(); await h(req(o), r); return r; };

const STAMP = Date.now();
const em = (t) => `cepl-${t}-${STAMP}@example.com`;
const userIds = [];
async function mkUser(tag, { verified = true } = {}) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${em(tag)}, 'x', ${tag}, ${verified ? new Date().toISOString() : null}) RETURNING id, email, email_verified_at`).rows[0];
  userIds.push(u.id);
  return { ...u, cookie: `ivy_session=${signSession(u.id)}` };
}
const row = async (id) => (await sql`SELECT email, user_id, name, phone, notes, portal_hidden_at FROM clients WHERE id = ${id}`).rows[0];
// What the portal shows an account (this also runs the auto-link).
const portal = async (u) => (await myClientIds(u)).map((c) => c.clientId);

async function run() {
  await ensureSchemaApplied();
  const owner = await mkUser('owner');
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${owner.id}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const helper = await mkUser('helper');
  await sql`INSERT INTO staff_members (workspace_id, name, email, color, active, owner_managed, user_id, permissions)
    VALUES (${wid}, 'Hal Helper', ${helper.email}, '#123456', TRUE, TRUE, ${helper.id}, '{"clients":true,"schedule":true}'::jsonb)`;
  const asHelper = { cookie: helper.cookie, headers: { 'x-helper-workspace': wid } };
  const mkClient = async (name, email, userId = null) => (await sql`INSERT INTO clients (workspace_id, name, email, user_id, notes)
    VALUES (${wid}, ${name}, ${email}, ${userId}, 'private notes') RETURNING id`).rows[0].id;

  try {
    // ════════════════════════════════════════════════════════════════
    console.log("\n[1] a helper cannot change a client's email");
    const vera = await mkUser('vera');
    const veraClient = await mkClient('Vera Client', vera.email);
    assert((await portal(vera)).includes(veraClient) && (await row(veraClient)).user_id === vera.id, 'Vera sees her record in her portal');
    let r = await call(clientById, { ...asHelper, method: 'PATCH', query: { id: veraClient }, body: { email: helper.email } });
    assert(r.statusCode === 403 && /Only the owner can change a client's email/.test(r.body?.error || ''), `the helper puts their own address on her record: refused (${r.statusCode})`);
    let c = await row(veraClient);
    assert(c.email === vera.email && c.user_id === vera.id, 'her record is untouched');
    assert(!(await portal(helper)).includes(veraClient) && (await portal(vera)).includes(veraClient), "it is not in the helper's portal, and still in hers");
    r = await call(clientById, { ...asHelper, method: 'PATCH', query: { id: veraClient }, body: { name: 'Vera C. Client', email: helper.email, notes: 'x' } });
    assert(r.statusCode === 403 && (await row(veraClient)).name === 'Vera Client', 'not even slipped in beside other changes (and nothing else is saved)');
    r = await call(clientById, { ...asHelper, method: 'PATCH', query: { id: veraClient }, body: { email: null } });
    assert(r.statusCode === 403 && (await row(veraClient)).email === vera.email, 'nor can the helper remove it');
    const walkIn = (await sql`INSERT INTO clients (workspace_id, name, phone, notes) VALUES (${wid}, 'Walk In', '+15555550177', 'has invoices') RETURNING id`).rows[0].id;
    r = await call(clientById, { ...asHelper, method: 'PATCH', query: { id: walkIn }, body: { email: helper.email } });
    assert(r.statusCode === 403 && (await row(walkIn)).email === null && !(await portal(helper)).includes(walkIn), 'or add their own to a client who has none');
    // The helper's form sends the whole record back; an unchanged address is not a change.
    r = await call(clientById, { ...asHelper, method: 'PATCH', query: { id: veraClient }, body: { name: 'Vera Q. Client', email: vera.email.toUpperCase(), phone: '+15555550144', notes: 'prefers mornings' } });
    c = await row(veraClient);
    assert(r.statusCode === 200 && c.name === 'Vera Q. Client' && c.phone === '+15555550144' && c.notes === 'prefers mornings' && c.email === vera.email && c.user_id === vera.id,
      `the helper can still edit the rest, with the address sent back unchanged (${r.statusCode})`);
    r = await call(clientsHandler, { ...asHelper, method: 'POST', body: { name: 'New Person', email: em('newperson') } });
    assert(r.statusCode === 201, `and can still add a new client with an email (${r.statusCode})`);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the address is checked');
    for (const bad of ['not an email', 'no-at-sign.example.com', 'two@@example.com', 'spaces in@example.com', `${'a'.repeat(250)}@example.com`]) {
      r = await call(clientById, { cookie: owner.cookie, method: 'PATCH', query: { id: veraClient }, body: { email: bad } });
      assert(r.statusCode === 400 && /doesn't look right/.test(r.body?.error || '') && (await row(veraClient)).email === vera.email, `"${bad.slice(0, 28)}" is refused on an existing client`);
    }
    r = await call(clientsHandler, { cookie: owner.cookie, method: 'POST', body: { name: 'Bad Address', email: 'not an email' } });
    assert(r.statusCode === 400 && /doesn't look right/.test(r.body?.error || ''), 'and on a new one');
    r = await call(clientsHandler, { cookie: owner.cookie, method: 'POST', body: { name: 'Phone Only', phone: '+15555550188' } });
    assert(r.statusCode === 201, 'a client with no email at all is still fine');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] the portal never takes a record from a live account');
    // However an address ends up on a record that someone else holds
    // (a merge, an import, old data), the holder keeps it.
    const stray = await mkUser('stray');
    const held = await mkClient('Held Record', stray.email, vera.id);
    assert(!(await portal(stray)).includes(held) && (await row(held)).user_id === vera.id, 'a record held by a live account is not handed to whoever matches its email');
    assert((await portal(vera)).includes(held), 'its holder still sees it');
    const free = await mkClient('Unlinked Record', stray.email);
    assert((await portal(stray)).includes(free) && (await row(free)).user_id === stray.id, 'a record nobody holds is still linked by email, as before');
    const unproven = await mkUser('unproven', { verified: false });
    const waiting = await mkClient('Waiting Record', unproven.email);
    assert((await portal(unproven)).length === 0 && (await row(waiting)).user_id === null, 'and only for an account whose email is confirmed');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] an owner correcting the address moves the record properly');
    // The owner mistyped: the record went to a stranger with that address.
    const typo = await mkUser('typo');
    const right = await mkUser('right');
    const rec = await mkClient('Rita Right', typo.email);
    assert((await portal(typo)).includes(rec), 'the stranger with the mistyped address sees the record');
    await sql`UPDATE clients SET portal_hidden_at = NOW() WHERE id = ${rec}`;   // and has hidden the business in their list
    r = await call(clientById, { cookie: owner.cookie, method: 'PATCH', query: { id: rec }, body: { email: `  ${right.email.toUpperCase()} ` } });
    c = await row(rec);
    assert(r.statusCode === 200 && c.email === right.email && c.user_id === null && c.portal_hidden_at === null, `the owner fixes it: saved tidy, and unlinked from the stranger at once (${r.statusCode})`);
    assert(!(await portal(typo)).includes(rec), 'the stranger no longer sees it');
    assert((await portal(right)).includes(rec) && (await row(rec)).user_id === right.id, 'the right person does, the next time they open their portal');
    r = await call(clientById, { cookie: owner.cookie, method: 'PATCH', query: { id: rec }, body: { email: right.email, name: 'Rita R. Right' } });
    assert(r.statusCode === 200 && (await row(rec)).user_id === right.id, 'saving the same address again does not unlink anyone');
    r = await call(clientById, { cookie: owner.cookie, method: 'PATCH', query: { id: rec }, body: { email: '' } });
    c = await row(rec);
    assert(r.statusCode === 200 && c.email === null && c.user_id === null && !(await portal(right)).includes(rec), 'removing the address unlinks it too');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] someone who closed their account and came back');
    const gone = await mkUser('gone');
    const goneClient = await mkClient('Gina Gone', gone.email, gone.id);
    // Closing an account keeps the row for 30 days with a changed address.
    await sql`UPDATE users SET deleted_at = NOW(), email = ${gone.email.replace('@', `+deleted-${gone.id}@`)} WHERE id = ${gone.id}`;
    const back = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${gone.email}, 'x', 'Gina Again', NOW()) RETURNING id, email, email_verified_at`).rows[0];
    userIds.push(back.id);
    assert((await portal(back)).includes(goneClient) && (await row(goneClient)).user_id === back.id, 'their new account gets the record their closed one held');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[6] the assistant follows the same rules');
    const ctx = { workspaceId: wid, userId: owner.id };
    const moved = await mkUser('moved');
    const aRec = await mkClient('Avery Assistant', typo.email);
    assert((await portal(typo)).includes(aRec), 'a record linked through one address');
    let out = await runApprovedTool('update_client', { client_id: aRec, email: 'nonsense' }, ctx);
    assert(!!out.error && /doesn't look right/.test(out.error) && (await row(aRec)).email === typo.email, 'a bad address is refused');
    out = await runApprovedTool('update_client', { client_id: aRec, email: moved.email.toUpperCase() }, ctx);
    c = await row(aRec);
    assert(!out.error && c.email === moved.email && c.user_id === null && !(await portal(typo)).includes(aRec) && (await portal(moved)).includes(aRec), 'a new address unlinks the old account and the new one picks it up');
    out = await runApprovedTool('update_client', { client_id: aRec, email: moved.email, notes: 'n' }, ctx);
    assert(!out.error && (await row(aRec)).user_id === moved.id, 'the same address again leaves the link alone');

    // ════════════════════════════════════════════════════════════════
    console.log("\n[7] the helper's edit form");
    const ui = readFileSync(new URL('../src/features/helper/HelperClients.jsx', import.meta.url), 'utf8');
    assert(/if \(client\) \{ delete body\.email; await api\.patch\(/.test(ui), 'editing a client does not send the email');
    assert(/client \? "Only the owner can change a client's email\." : null/.test(ui) && /readOnly aria-readonly="true"/.test(ui), 'the field is shown read-only, with the reason');
  } finally {
    await sql`DELETE FROM workspaces WHERE id = ${wid}`.catch(() => {});
    for (const id of userIds) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error('crashed:', e); process.exit(1); });
