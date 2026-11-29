// POST /api/me/accept-terms { version }
//
// Records a user's acceptance of a versioned legal document. The
// version must match the current server-side CURRENT_TERMS_VERSION -
// we don't accept arbitrary version strings. Two writes:
//   1. Append a row to legal_acceptances (immutable audit trail with
//      IP + user_agent for evidentiary purposes).
//   2. Denormalize onto users.terms_version + terms_accepted_at so
//      auth/me can answer "have they accepted current?" with one
//      cheap column read.
//
// IMPORTANT - never delete legal_acceptances rows. They're our proof
// the user agreed to the version of the terms in effect at that time.
import { sql } from '../_lib/db.js';
import { requireUser, invalidateUserCache } from '../_lib/auth.js';
import { readBody } from '../_lib/body.js';
import { requireSameOrigin } from '../_lib/security.js';
import { getClientIp } from '../_lib/rate-limit.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION, HIPAA_CONFIRMATION_VERSION } from '../_lib/legal.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;

    const body = await readBody(req);
    const version = (body.version || '').toString().trim();
    const ip0 = getClientIp(req);
    const ua0 = req.headers['user-agent']?.toString().slice(0, 500) || null;

    // { document: 'privacy', version } acknowledges a Privacy Policy update.
    if (body.document === 'privacy') {
      if (version !== CURRENT_PRIVACY_VERSION) {
        return badRequest(res, `Version mismatch. Server expects ${CURRENT_PRIVACY_VERSION}.`);
      }
      await sql`
        INSERT INTO legal_acceptances (user_id, document, version, ip, user_agent)
        VALUES (${user.id}, 'privacy', ${version}, ${ip0}, ${ua0})
      `;
      await sql`
        UPDATE users SET privacy_version = ${version}, privacy_accepted_at = NOW()
         WHERE id = ${user.id}
      `;
      invalidateUserCache(user.id);
      return ok(res, { ok: true, document: 'privacy', version, acceptedAt: new Date().toISOString() });
    }

    if (version !== CURRENT_TERMS_VERSION) {
      return badRequest(res, `Version mismatch. Server expects ${CURRENT_TERMS_VERSION}.`);
    }

    const ip = getClientIp(req);
    const ua = req.headers['user-agent']?.toString().slice(0, 500) || null;

    // Audit row (immutable).
    await sql`
      INSERT INTO legal_acceptances (user_id, document, version, ip, user_agent)
      VALUES (${user.id}, 'terms', ${version}, ${ip}, ${ua})
    `;
    // An owner accepting updated Terms also confirms their business is not
    // covered by HIPAA (the prompt says so for owners; Terms 6.8).
    if (body.hipaaConfirmation === true) {
      await sql`
        INSERT INTO legal_acceptances (user_id, document, version, ip, user_agent)
        VALUES (${user.id}, 'hipaa_confirmation', ${HIPAA_CONFIRMATION_VERSION}, ${ip}, ${ua})
      `;
    }
    // Denormalized snapshot for cheap reads.
    await sql`
      UPDATE users
      SET terms_version = ${version}, terms_accepted_at = NOW()
      WHERE id = ${user.id}
    `;
    // Drop the cached user row so the next /api/auth/me sees the new
    // acceptance and the prompt does not reappear for the cache's lifetime.
    invalidateUserCache(user.id);

    return ok(res, {
      ok: true,
      version,
      acceptedAt: new Date().toISOString(),
    });
  } catch (err) {
    return serverError(res, err);
  }
}
