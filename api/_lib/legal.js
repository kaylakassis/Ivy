// Versioned legal documents. Bump the version string when you
// substantively change the Terms or Privacy text - every existing user
// will be force-prompted to re-accept on their next request.
//
// Format: ISO-date string. Easier to scan than a semver. Pair this with
// the matching content edits in src/features/legal/TermsPage.jsx and
// PrivacyPage.jsx; the on-disk version constant in those files is just
// for display, this constant is the source of truth.
//
// IMPORTANT: have a real attorney review the actual policy text before
// charging anyone. The text here is best-effort template language, not
// legal advice.
export const CURRENT_TERMS_VERSION = '2026-11-28';

// When the current Terms and Privacy Policy take effect. Both promise at
// least 14 days' notice of a material change, so between the day they are
// published and this moment a person who already accepted an earlier
// version is shown the update and may put off answering ("Remind me
// later"). From this moment on, accepting is required to keep using Ivy.
//
// The Terms and the Privacy Policy dated November 28, 2026 were published
// on November 29, so the earliest date that honours the 14 days is
// December 13, which is also the date printed in the Privacy Policy.
// Midnight in California at the start of that day.
export const LEGAL_EFFECTIVE_AT = '2026-12-13T08:00:00Z';
export const LEGAL_EFFECTIVE_LABEL = 'December 13, 2026';

// True while the notice period for the current documents is still running.
export function inLegalNoticePeriod(now = Date.now()) {
  return now < Date.parse(LEGAL_EFFECTIVE_AT);
}

// Earlier Terms versions still accepted AT SIGN-UP, for the same reason as
// PRIOR_PRIVACY_VERSIONS below: an iPhone app already in the App Store
// carries its own copy of the Terms and keeps sending that version until
// people update. We record exactly the version the person accepted. They
// are asked to accept the current Terms the first time they open a copy of
// the app (or the website) that can show them (api/auth/me.js).
export const PRIOR_TERMS_VERSIONS = ['2026-11-24', '2026-11-19', '2026-05-05'];

// The version to record for a sign-up, or null when it is not one we accept.
export function acceptableTermsVersion(v) {
  const s = String(v || '');
  if (s === CURRENT_TERMS_VERSION || PRIOR_TERMS_VERSIONS.includes(s)) return s;
  return null;
}

// Same versioning contract for the Privacy Policy - when you
// substantively change /privacy text, bump this string + the mirror
// in src/lib/legal.js, and every existing user will be re-prompted
// to re-accept on their next request. legal_acceptances stores both
// (document='terms', document='privacy') so the audit trail can show
// exactly which version of each they saw.
export const CURRENT_PRIVACY_VERSION = '2026-11-28';

// Earlier Privacy Policy versions still accepted AT SIGN-UP. The iPhone
// app ships its own copy of the policy and its version number, so a build
// already in the App Store keeps sending the version it shows until people
// update. We record exactly the version the person accepted, and anyone on
// an older version sees the in-app "We updated our Privacy Policy" notice
// (api/auth/me.js privacy.needsAcknowledgement). Drop an entry once the
// app builds that ship it are no longer in use.
export const PRIOR_PRIVACY_VERSIONS = ['2026-11-24', '2026-11-19', '2026-11-05', '2026-10-31', '2026-05-25'];

// The version to record for a sign-up, or null when it is not one we accept.
export function acceptablePrivacyVersion(v) {
  const s = String(v || '');
  if (s === CURRENT_PRIVACY_VERSION || PRIOR_PRIVACY_VERSIONS.includes(s)) return s;
  return null;
}

// The confirmation a business gives that it is not covered by HIPAA (Terms
// 6.8; the Privacy Policy says each business is asked when it creates an
// account, and that the confirmation is kept). Stored in legal_acceptances
// as document 'hipaa_confirmation' with this version of the wording.
export const HIPAA_CONFIRMATION_VERSION = '2026-11-28';

// Returns true if the user has accepted the current Terms version.
// Acceptance is denormalized onto users.terms_version for cheap lookups
// - the legal_acceptances table holds the full audit trail with IP+UA.
export function hasAcceptedCurrentTerms(user) {
  if (!user) return false;
  return user.terms_version === CURRENT_TERMS_VERSION;
}

// Same check for the Privacy Policy. Denormalized onto
// users.privacy_version so /api/auth/me can return acceptance state
// alongside terms without an extra round trip.
export function hasAcceptedCurrentPrivacy(user) {
  if (!user) return false;
  return user.privacy_version === CURRENT_PRIVACY_VERSION;
}
