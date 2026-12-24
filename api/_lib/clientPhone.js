// One way to store a client's phone number, and one way to find a client
// by it.
//
// Every path that takes a phone number stores it in the international
// form "+15551234567" (normalizePhone), except that a booking the owner
// added by hand stored whatever was typed. "(555) 123-4567" one day and
// "555.123.4567" the next did not match each other, or the "+15551234567"
// the same person left when booking online, so one client became two or
// three records, each with part of their history, and text reminders went
// to none of the hand-typed ones.
import { sql } from './db.js';
import { normalizePhone } from './sms.js';

// What to store for a typed number: the international form when it can be
// read as a phone number, otherwise what was typed (a short local number,
// an extension), so nothing an owner types is refused or lost.
export function storablePhone(raw) {
  const typed = raw == null ? '' : String(raw).trim().slice(0, 40);
  if (!typed) return null;
  return normalizePhone(typed) || typed;
}

// The digit strings an older record of the same number may hold once its
// punctuation is removed: with the country code, and for +1 numbers also
// without it ("(555) 123-4567" was the usual way to type one).
function digitForms(stored) {
  const digits = String(stored || '').replace(/\D/g, '');
  if (digits.length < 7) return [];
  const forms = [digits];
  if (String(stored).startsWith('+1') && digits.length === 11) forms.push(digits.slice(1));
  return forms;
}

// The oldest client record in this business with this phone number,
// however it was typed then or now. Returns { id } or null.
export async function findClientByPhone(workspaceId, raw) {
  const typed = raw == null ? '' : String(raw).trim().slice(0, 40);
  if (!workspaceId || !typed) return null;
  const stored = storablePhone(typed);
  const [a = null, b = null] = digitForms(stored);
  const { rows } = await sql`
    SELECT id FROM clients
     WHERE workspace_id = ${workspaceId}
       AND phone IS NOT NULL AND phone <> ''
       AND (phone = ${stored} OR phone = ${typed}
            OR (${a}::text IS NOT NULL AND regexp_replace(phone, '[^0-9]', '', 'g') IN (${a}::text, COALESCE(${b}::text, ${a}::text))))
     ORDER BY created_at ASC, id ASC
     LIMIT 1
  `;
  return rows[0] || null;
}
