// Shared serializers + helpers for the messages tables.
import { sql } from './db.js';

export function serializeThread(row) {
  if (!row) return null;
  return {
    id:             row.id,
    clientId:       row.client_id,
    clientName:     row.client_name,
    clientEmail:    row.client_email,
    mode:           row.mode,
    unreadBiz:      row.unread_biz,
    unreadClient:   row.unread_client,
    lastMessageAt:  row.last_message_at,
    lastPreview:    row.last_message_preview || '',
    // SMS channel availability for the composer (phone + consent on file).
    clientPhone:    row.client_phone || null,
    smsConsent:     !!row.client_sms_consent_at,
    createdAt:      row.created_at,
  };
}

// The public contact form (api/calendar/public/contact.js) needs no
// sign-in: anyone can type any email address into it. A message that came
// in that way sits in the conversation of whoever owns that address, so it
// must never read as something they sent from their own account.
//   - `unverified: true` and `rawText` (the words as typed) are for current
//     screens, which show their own label.
//   - `text` carries the notice itself, so an app build already on
//     someone's phone, which only knows `text`, shows it too.
// The sender's network address in `meta` stays on the server.
export const PUBLIC_FORM_NOTICE = 'Sent through the public contact form. Not confirmed as written by this person.';
export const PUBLIC_FORM_PREVIEW_PREFIX = 'Contact form: ';
export function isPublicFormMessage(row) {
  return row?.kind === 'public-contact';
}

export function serializeMessage(row) {
  if (!row) return null;
  if (isPublicFormMessage(row)) {
    return {
      id:           row.id,
      threadId:     row.thread_id,
      sender:       row.sender,
      text:         `${PUBLIC_FORM_NOTICE}\n\n${row.text || ''}`,
      rawText:      row.text || '',
      unverified:   true,
      attachments:  row.attachments || [],
      kind:         row.kind,
      meta:         { source: 'public-contact' },
      createdAt:    row.created_at,
    };
  }
  return {
    id:           row.id,
    threadId:     row.thread_id,
    sender:       row.sender,
    text:         row.text,
    attachments:  row.attachments || [],
    kind:         row.kind,
    meta:         row.meta || {},
    createdAt:    row.created_at,
  };
}

// Fetch a thread (with client info) and verify it belongs to the workspace.
export async function fetchOwnedThread({ id, workspaceId }) {
  if (!id) return null;
  const { rows } = await sql`
    SELECT t.*, c.name AS client_name, c.email AS client_email,
           c.user_id AS client_user_id,
           c.phone AS client_phone, c.sms_consent_at AS client_sms_consent_at
    FROM message_threads t
    JOIN clients c ON c.id = t.client_id AND c.workspace_id = t.workspace_id
    WHERE t.id = ${id} AND t.workspace_id = ${workspaceId}
  `;
  return rows[0] || null;
}
