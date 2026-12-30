// Group chat: who an invite link lets in, and what a reaction can be.
//
//   [1] An invite link made a client record under the account's email
//       even when that email had never been confirmed. Sign-up gives a
//       session before the email is confirmed, so anyone with an invite
//       link could plant a client record under somebody else's address.
//   [2] A member the business removed could click the same link and be
//       back in the group a second later. A removal is now remembered: a
//       link made before it no longer works for that member; a new invite
//       from the owner, or the owner adding them again, still does.
//   [3] A reaction could be any text up to 16 characters, shown to the
//       whole group. It is now one of the six the app offers.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/group-invite-removed-member.test.mjs
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import invites from '../api/messages/groups/[id]/invites.js';
import acceptInvite from '../api/me/groups/accept-invite.js';
import removeMember from '../api/messages/groups/[id]/members/[clientId].js';
import addMembers from '../api/messages/groups/[id]/members.js';
import leaveGroup from '../api/me/groups/[id]/leave.js';
import meGroup from '../api/me/groups/[id].js';
import clientReact from '../api/me/groups/[id]/messages/[mid]/reactions.js';
import ownerReact from '../api/messages/groups/[id]/messages/[mid]/reactions.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const req = ({ method = 'GET', cookie, query = {}, body } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function account(label, { confirmed = true, email = null } = {}) {
  const addr = email || `gir-${label}-${S}@example.com`;
  const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${addr}, 'x', ${label}, ${confirmed ? new Date().toISOString() : null}, '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  return { id, email: addr, cookie: `ivy_session=${signSession(id)}` };
}

async function run() {
  await ensureSchemaApplied();

  const owner = await account('owner');
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner.id}, 'Group Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  const gid = (await sql`INSERT INTO group_threads (workspace_id, name, mode) VALUES (${wid}, 'Tuesday group', 'open') RETURNING id`).rows[0].id;
  const mint = async () => {
    const r = await call(invites, req({ method: 'POST', cookie: owner.cookie, query: { id: gid }, body: { maxUses: 50 } }));
    return r.body?.invite?.token;
  };
  const accept = (who, token) => call(acceptInvite, req({ method: 'POST', cookie: who.cookie, body: { token } }));
  const memberRow = async (who) => (await sql`
    SELECT m.left_at, m.removed_at, m.client_id FROM group_thread_members m
      JOIN clients c ON c.id = m.client_id
     WHERE m.thread_id = ${gid} AND c.user_id = ${who.id}`).rows[0] || null;
  const isMember = async (who) => { const m = await memberRow(who); return !!m && !m.left_at; };
  const uses = async (token) => {
    const { hashInviteToken } = await import('../api/_lib/groupChat.js');
    return (await sql`SELECT used_count FROM group_invite_tokens WHERE token_hash = ${hashInviteToken(token)}`).rows[0]?.used_count;
  };
  const link = await mint();
  assert(typeof link === 'string' && link.length > 10, 'the owner makes an invite link');

  console.log('\n[1] an account whose email was never confirmed');
  // The address belongs to someone else; the attacker only typed it at sign-up.
  const victimEmail = `gir-victim-${S}@example.com`;
  const squatter = await account('squatter', { confirmed: false, email: victimEmail });
  let r = await accept(squatter, link);
  assert(r.statusCode === 403, `the invite is not accepted (got ${r.statusCode})`);
  assert(typeof r.body?.error === 'string' && /[Cc]onfirm your email/.test(r.body.error) && !/[\u2013\u2014]/.test(r.body.error), `and says to confirm the email first ("${r.body?.error}")`);
  let planted = (await sql`SELECT COUNT(*)::int AS n FROM clients WHERE workspace_id = ${wid} AND LOWER(email) = ${victimEmail}`).rows[0].n;
  assert(planted === 0, `no client record was made under that address (found ${planted})`);
  assert(await uses(link) === 0, 'and the link was not used up');
  // The business already has that person as a client: still nothing for the squatter.
  const victimClient = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, 'Real Victim', ${victimEmail}, 'active') RETURNING id`).rows[0].id;
  r = await accept(squatter, link);
  const vc = (await sql`SELECT user_id FROM clients WHERE id = ${victimClient}`).rows[0];
  assert(r.statusCode === 403 && vc.user_id === null && !(await isMember(squatter)), 'nor can they join as a client the business already has under that address');
  // Once the address is confirmed, the same link works.
  await sql`UPDATE users SET email_verified_at = NOW() WHERE id = ${squatter.id}`;
  r = await accept(squatter, link);
  const joinedAs = (await sql`SELECT left_at FROM group_thread_members WHERE thread_id = ${gid} AND client_id = ${victimClient}`).rows[0];
  assert(r.statusCode === 200 && r.body?.groupId === gid && !!joinedAs && !joinedAs.left_at, `after confirming the email the same link works, as that client (got ${r.statusCode})`);
  // Someone the business already linked to their account can join whatever the state of their email.
  const linked = await account('linked', { confirmed: false });
  await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id) VALUES (${wid}, 'Linked Client', ${linked.email}, 'active', ${linked.id})`;
  r = await accept(linked, link);
  assert(r.statusCode === 200 && await isMember(linked), `an account already linked to a client record joins as that record (got ${r.statusCode})`);
  const newcomer = await account('newcomer');
  r = await accept(newcomer, link);
  const made = (await sql`SELECT source, user_id FROM clients WHERE workspace_id = ${wid} AND LOWER(email) = ${newcomer.email}`).rows[0];
  assert(r.statusCode === 200 && made?.source === 'group_invite' && made.user_id === newcomer.id, 'a confirmed newcomer still gets a client record and joins');

  console.log('\n[2] a member the business removed');
  const mona = await account('mona');
  r = await accept(mona, link);
  assert(r.statusCode === 200 && await isMember(mona), 'she joins with the link');
  const usedAfterJoin = await uses(link);
  const monaClient = (await memberRow(mona)).client_id;
  r = await call(removeMember, req({ method: 'DELETE', cookie: owner.cookie, query: { id: gid, clientId: monaClient } }));
  assert(r.statusCode === 204 && !(await isMember(mona)), `the owner removes her (got ${r.statusCode})`);
  r = await accept(mona, link);
  assert(r.statusCode === 403 && !(await isMember(mona)), `the old link does not let her back in (got ${r.statusCode})`);
  assert(typeof r.body?.error === 'string' && /removed/.test(r.body.error) && !/[\u2013\u2014]/.test(r.body.error), `she is told why ("${r.body?.error}")`);
  assert(await uses(link) === usedAfterJoin, 'the refused try does not use up the link');
  r = await call(meGroup, req({ cookie: mona.cookie, query: { id: gid } }));
  assert(r.statusCode === 404, 'and she cannot read the group');
  const others = await account('other');
  r = await accept(others, link);
  assert(r.statusCode === 200, 'the same link still works for everyone else');
  // A new invite from the owner is the owner changing their mind.
  const freshLink = await mint();
  r = await accept(mona, freshLink);
  assert(r.statusCode === 200 && await isMember(mona), `a new invite from the owner lets her back in (got ${r.statusCode})`);
  assert((await memberRow(mona)).removed_at === null, 'and the removal is forgotten');
  // Removed again: neither link made before the removal works now.
  await call(removeMember, req({ method: 'DELETE', cookie: owner.cookie, query: { id: gid, clientId: monaClient } }));
  r = await accept(mona, freshLink);
  const r2 = await accept(mona, link);
  assert(r.statusCode === 403 && r2.statusCode === 403 && !(await isMember(mona)), 'removed again, no link made before that works');
  // The owner adding her by hand also brings her back, for good.
  r = await call(addMembers, req({ method: 'POST', cookie: owner.cookie, query: { id: gid }, body: { clientIds: [monaClient] } }));
  assert(r.statusCode === 200 && await isMember(mona) && (await memberRow(mona)).removed_at === null, 'the owner adding her again brings her back');
  // Leaving by yourself is not a removal: the link still works.
  r = await call(leaveGroup, req({ method: 'POST', cookie: mona.cookie, query: { id: gid } }));
  assert(r.statusCode === 200 && !(await isMember(mona)), 'she leaves by herself');
  r = await accept(mona, link);
  assert(r.statusCode === 200 && await isMember(mona), `and can come back with the link (got ${r.statusCode})`);

  console.log('\n[3] reactions');
  const mid = (await sql`INSERT INTO group_messages (thread_id, workspace_id, sender, kind, text) VALUES (${gid}, ${wid}, 'biz', 'text', 'Class is at 7') RETURNING id`).rows[0].id;
  const react = (who, emoji) => call(clientReact, req({ method: 'POST', cookie: who.cookie, query: { id: gid, mid }, body: { emoji } }));
  const unreact = (who, emoji) => call(clientReact, req({ method: 'DELETE', cookie: who.cookie, query: { id: gid, mid, emoji } }));
  const stored = async () => (await sql`SELECT emoji FROM group_message_reactions WHERE message_id = ${mid} ORDER BY emoji`).rows.map((x) => x.emoji);
  r = await react(mona, '👍');
  assert(r.statusCode === 200 && (await stored()).includes('👍'), 'a thumbs up is added');
  for (const bad of ['FREE $$ bit.ly/x', 'call 5550100', '<b>hi</b>', 'a']) {
    r = await react(mona, bad);
    assert(r.statusCode === 400 && !(await stored()).includes(bad), `"${bad}" is not a reaction (got ${r.statusCode})`);
  }
  r = await react(mona, '🤡');
  assert(r.statusCode === 400, 'nor is an emoji the app does not offer');
  r = await react(mona, '');
  assert(r.statusCode === 400, 'an empty reaction is still refused');
  r = await react(mona, '\u2764');
  assert(r.statusCode === 200 && (await stored()).includes('\u2764\uFE0F') && !(await stored()).includes('\u2764'), 'a heart sent without its variation mark is stored as the listed heart');
  for (const e of ['❤️', '🎉', '🔥', '😂', '👀']) {
    r = await react(newcomer, e);
    assert(r.statusCode === 200, `${e} is accepted`);
  }
  r = await unreact(mona, '👍');
  assert(r.statusCode === 204 && !(await stored()).includes('👍'), 'a reaction can be taken back');
  r = await unreact(mona, '\u2764');
  assert(r.statusCode === 204 && (await sql`SELECT COUNT(*)::int AS n FROM group_message_reactions WHERE message_id = ${mid} AND reactor_client_id = ${monaClient}`).rows[0].n === 0, 'the heart too, however it is sent');
  // One stored before the rule can still be removed by whoever added it.
  await sql`INSERT INTO group_message_reactions (message_id, workspace_id, reactor_client_id, emoji) VALUES (${mid}, ${wid}, ${monaClient}, 'old text')`;
  r = await unreact(mona, 'old text');
  assert(r.statusCode === 204 && !(await stored()).includes('old text'), 'a text reaction stored earlier can still be removed');
  // The business's own reactions follow the same list.
  r = await call(ownerReact, req({ method: 'POST', cookie: owner.cookie, query: { id: gid, mid }, body: { emoji: 'SALE today' } }));
  assert(r.statusCode === 400 && !(await stored()).includes('SALE today'), `the business cannot react with text either (got ${r.statusCode})`);
  r = await call(ownerReact, req({ method: 'POST', cookie: owner.cookie, query: { id: gid, mid }, body: { emoji: '🎉' } }));
  assert(r.statusCode === 200, `and its listed reactions work (got ${r.statusCode})`);
}

run().catch((e) => { fail++; console.error('CRASH', e); }).finally(() => {
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});
