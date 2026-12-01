// Which inbox does this address really deliver to?
//
// One person can make as many "different" addresses as they like that all
// land in one inbox: Gmail ignores dots (j.ane = jane) and, like most mail
// providers, ignores anything after a plus sign (jane+2 = jane). Sign-up
// treats each spelling as its own account, which is right: people use these
// on purpose. But for the LIMIT on how many business accounts one inbox may
// open, every spelling counts as the same inbox.
//
//   Jane.Doe+ivy2@GoogleMail.com  ->  janedoe@gmail.com
//   jane+test@studio.com          ->  jane@studio.com
//
// This is only ever used for counting. It is never used to decide who owns
// an account, to sign anyone in, or to send mail.
const GMAIL = new Set(['gmail.com', 'googlemail.com']);

export function canonicalInbox(email) {
  const s = String(email || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at < 1 || at === s.length - 1) return s;
  let local = s.slice(0, at);
  let domain = s.slice(at + 1);
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL.has(domain)) {
    domain = 'gmail.com';
    const undotted = local.replace(/\./g, '');
    if (undotted) local = undotted;
  }
  return `${local}@${domain}`;
}

// The same rule in SQL, for filling in accounts made before the column
// existed (api/_lib/schema.js). Kept here so the test can hold the two equal.
export const CANONICAL_INBOX_SQL = `
  CASE WHEN split_part(lower(email), '@', 2) IN ('gmail.com', 'googlemail.com')
       THEN COALESCE(NULLIF(replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', ''), ''), split_part(split_part(lower(email), '@', 1), '+', 1)) || '@gmail.com'
       ELSE split_part(split_part(lower(email), '@', 1), '+', 1) || '@' || split_part(lower(email), '@', 2)
  END`;
