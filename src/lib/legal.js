// Frontend mirror of api/_lib/legal.js. Bumping the version means
// updating both files together - tests in /api will reject signups
// pinned to a stale version, so a mismatch will surface immediately.
export const CURRENT_TERMS_VERSION = '2026-11-28';

// Privacy Policy gets the same separate-from-terms versioning so a
// material change to data-handling practices can re-prompt acceptance
// independently of any terms change.
export const CURRENT_PRIVACY_VERSION = '2026-11-28';

// The sentence a business confirms at sign-up, and existing owners confirm
// when they accept updated Terms (Terms 6.8). The words follow the Terms.
export const HIPAA_CONFIRMATION_TEXT = 'I confirm that my business is not subject to HIPAA in connection with its use of Ivy, and that I will not store protected health information (PHI) in Ivy.';
