// POST /api/me/groups/accept-invite  body: { token }
//
// Looks up the (un-revoked, un-expired, under-quota) invite token.
// Resolves the calling user → clients-row in the invite's workspace
// (or creates one keyed to their verified email; an unconfirmed account
// with no record there is refused). Inserts a group_thread_members row,
// unless the business removed this member after the invite was made.
// Returns { groupId, threadName }.
import { sql } from '../../_lib/db.js';
import { findClientByEmail } from '../../_lib/clientResolve.js';
import { requireUser } from '../../_lib/auth.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { readBody } from '../../_lib/body.js';
import { hashInviteToken } from '../../_lib/groupChat.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../../_lib/json.js';

export default async function handler(req, res) {
  if (!requireSameOrigin(req, res)) return;
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const body = await readBody(req);
    const plaintext = String(body.token || '').trim();
    if (!plaintext) return badRequest(res, 'token required');
    const hash = hashInviteToken(plaintext);

    const t = await sql`
      SELECT id, thread_id, workspace_id, max_uses, used_count, expires_at, revoked_at, created_at
        FROM group_invite_tokens
       WHERE token_hash = ${hash} LIMIT 1
    `;
    const invite = t.rows[0];
    if (!invite) return badRequest(res, 'Invalid invite');
    if (invite.revoked_at) return badRequest(res, 'This invite was revoked');
    if (invite.expires_at && new Date(invite.expires_at) <= new Date()) {
      return badRequest(res, 'This invite has expired');
    }
    if (invite.used_count >= invite.max_uses) {
      return badRequest(res, 'This invite is fully claimed');
    }
    // An archived group is closed to new joiners - old invite links must
    // not let someone in (posting is already blocked, but joining would
    // still fire an 'invite_accepted' system message into the thread).
    const thread = (await sql`
      SELECT name, archived FROM group_threads WHERE id = ${invite.thread_id} LIMIT 1
    `).rows[0];
    if (!thread) return badRequest(res, 'This group no longer exists');
    if (thread.archived) return badRequest(res, 'This group has been archived by the business');

    // Resolve the user → clients-row in the invite's workspace. Prefer
    // an existing row (matched by user_id, then by email if verified).
    // Email match requires verified email - same SECURITY rule as
    // myClientIds - so a stranger can't claim invites against someone
    // else's known email.
    let client = (await sql`
      SELECT id FROM clients
       WHERE workspace_id = ${invite.workspace_id} AND user_id = ${user.id}
       LIMIT 1
    `).rows[0];
    if (!client && user.email && user.email_verified_at) {
      // Capitals do not matter (findClientByEmail).
      client = await findClientByEmail(invite.workspace_id, user.email);
    }
    if (!client) {
      // No record to join as, so one is about to be made under this
      // account's email. That is only safe for an address the person has
      // confirmed: sign-up gives a session before the email is confirmed,
      // so otherwise anyone with an invite link could plant a client
      // record under somebody else's address (and that person's later
      // bookings and messages would land on it).
      if (!user.email || !user.email_verified_at) {
        return res.status(403).json({
          error: 'Confirm your email address first, then open the invite link again.',
          code: 'email-unconfirmed',
        });
      }
      const ins = await sql`
        INSERT INTO clients (workspace_id, name, email, stage, source, user_id)
        VALUES (${invite.workspace_id},
                ${user.name || user.email},
                ${user.email?.toLowerCase()},
                'active', 'group_invite', ${user.id})
        RETURNING id
      `;
      client = ins.rows[0];
    }

    // Already an active member? This is an idempotent re-click — don't burn a
    // use (the old code incremented used_count on every click).
    const membership = (await sql`
      SELECT left_at, removed_at FROM group_thread_members
       WHERE thread_id = ${invite.thread_id} AND client_id = ${client.id}
       LIMIT 1
    `).rows[0];
    const alreadyMember = !!membership && !membership.left_at;
    // The business removed this member. A link that already existed then
    // must not let them straight back in; an invite made after the removal
    // (or the owner adding them again) still does.
    if (membership?.left_at && membership.removed_at
        && new Date(invite.created_at) <= new Date(membership.removed_at)) {
      return res.status(403).json({
        error: 'You were removed from this group. Ask the business for a new invite.',
        code: 'removed',
      });
    }

    if (!alreadyMember) {
      // Atomically CLAIM one use BEFORE adding the member, so two concurrent
      // redeems of a max_uses=1 invite can't both succeed (the previous
      // read-then-write let both pass the quota check and both be added).
      const claim = await sql`
        UPDATE group_invite_tokens SET used_count = used_count + 1
         WHERE id = ${invite.id} AND used_count < max_uses
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > NOW())
        RETURNING id
      `;
      if (claim.rows.length === 0) return badRequest(res, 'This invite is fully claimed');
    }

    // Add to the group (idempotent for a rejoin).
    await sql`
      INSERT INTO group_thread_members (thread_id, client_id, workspace_id)
      VALUES (${invite.thread_id}, ${client.id}, ${invite.workspace_id})
      ON CONFLICT (thread_id, client_id) DO UPDATE
        SET left_at = NULL,
            removed_at = NULL,
            unread_count = 0
    `;
    await sql`
      INSERT INTO group_messages (thread_id, workspace_id, sender, kind, text)
      VALUES (${invite.thread_id}, ${invite.workspace_id}, 'system', 'invite_accepted',
              ${`${user.name || user.email} joined via invite link.`})
    `;
    return ok(res, { groupId: invite.thread_id, threadName: thread.name || null });
  } catch (err) {
    return serverError(res, err);
  }
}
