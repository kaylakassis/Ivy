// One email address, cleaned, or null. Used wherever a person types "send
// it to this address" and the server later mails whatever is stored:
// a list ("a@x.com, b@y.com"), an array, a display name with angle
// brackets or anything else that is not a single plain address is not
// accepted, so a setting can never fan one message out to many inboxes.
// Shared by the server (delivery) and the editor (the hint under the box).
export function oneEmailAddress(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (!s || s.length > 254) return null;
  if (!/^[^\s@,;:<>"'()[\]\\]+@[^\s@,;:<>"'()[\]\\]+\.[^\s@,;:<>"'()[\]\\]+$/.test(s)) return null;
  return s;
}
