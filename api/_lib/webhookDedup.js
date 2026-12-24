// Webhook event deduplication.
//
// Every payment-provider webhook handler calls `markProcessed(provider,
// eventId, workspaceId)` immediately after signature verification.
// Returns:
//   - true  → this delivery should do the work
//   - false → the event was already handled, caller answers 200
//   - throws EventInFlightError → another delivery of the same event is
//     being handled right now (or stopped part way very recently); the
//     caller's catch answers 5xx so the provider sends it again later
//
// Why insert-first dedup (vs. application-state checks): payment
// providers retry aggressively on any non-2xx response, AND on
// timeout. A handler that 500s mid-write (e.g. notifyOwner threw,
// or Postgres blipped) leaves application state in a half-written
// place - the next delivery sees that state and the application-
// state guard may or may not catch it. This table is the single
// source of truth for "have we seen event X yet?".
//
// Claimed is not the same as done. The claim is written BEFORE the work.
// A handler that throws releases its claim (releaseProcessed) so the
// provider's retry runs again. But a function the platform stops part way
// (its time limit, a crash, a deploy) never reaches that catch: the claim
// stayed, every retry was answered "already handled", and the event (a
// payment, a refund, a cancelled subscription) was lost for good.
//
// So a claim now has two states. It is written with completed_at empty
// and only stamped once the handler has returned (withEventClaims, which
// every webhook's default export is wrapped in). A retry that finds a
// claim that never completed takes it over once it is older than any
// function can still be running, and does the work again. The handlers'
// own guards (invoice already paid, gift card already issued, and so on)
// keep that second run from applying anything twice, exactly as they do
// after a release.
//
// Backed by webhook_event_dedup (see schema.js). A nightly retention
// cron trims rows older than 90 days (providers don't retry past
// then - Stripe retries for up to 3 days, Square for ~24h, PayPal
// for ~25 hours).
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from './db.js';
import { keepAlive } from './keepAlive.js';

// Longer than the longest a webhook function can run (300 seconds on this
// platform), so a claim this old with no completion stamp belongs to a
// run that is certainly no longer going.
export const TAKEOVER_AFTER_MINUTES = 6;

export class EventInFlightError extends Error {
  constructor(provider, eventId) {
    super(`Webhook event ${provider}/${eventId} is still being handled by an earlier delivery. Send it again later.`);
    this.code = 'event_in_flight';
    this.status = 503;
  }
}

// The claims taken during one request, so they can be stamped complete
// when the handler returns. Empty outside withEventClaims.
const requestClaims = new AsyncLocalStorage();
const keyOf = (provider, eventId) => `${provider}\u0000${eventId}`;

// Wrap a webhook's handler: `export default withEventClaims(handler)`.
// When the handler returns, every claim it took (and did not release) is
// stamped complete. If it throws, or the function is stopped before it
// returns, nothing is stamped and a later retry takes the claim over.
export function withEventClaims(handler) {
  return async function claimTrackedHandler(req, res) {
    const mine = new Map();
    const out = await requestClaims.run(mine, () => handler(req, res));
    if (mine.size > 0) {
      // keepAlive: the response has usually been sent by now; make sure
      // the platform lets these stamps finish.
      await keepAlive(Promise.all([...mine.values()].map((c) => completeProcessed(c.provider, c.eventId))));
    }
    return out;
  };
}

// Stamp a claim as done. Called by withEventClaims; exported for a caller
// that claims outside a wrapped handler.
export async function completeProcessed(provider, eventId) {
  if (!eventId) return;
  try {
    await sql`
      UPDATE webhook_event_dedup SET completed_at = NOW()
       WHERE provider = ${provider} AND event_id = ${eventId} AND completed_at IS NULL
    `;
  } catch (err) {
    // Not stamped: a later delivery of this event would run again after
    // the takeover window, which the handlers' own guards make safe.
    // eslint-disable-next-line no-console
    console.error(`[webhookDedup] ${provider}/${eventId} completion stamp failed:`, err.message);
  }
}

// Release a claim taken by markProcessed. Call this if processing THROWS
// after the claim was inserted - otherwise the provider's retry would be
// deduped (returns 200) and the event silently lost (the claim-before-
// process failure mode). After release, the retry re-runs the handler;
// the handlers' natural idempotency guards (invoice already paid,
// gift-card PI already issued, etc.) keep the re-run from double-applying.
export async function releaseProcessed(provider, eventId) {
  if (!eventId) return;
  requestClaims.getStore()?.delete(keyOf(provider, eventId));
  try {
    await sql`
      DELETE FROM webhook_event_dedup
       WHERE provider = ${provider} AND event_id = ${eventId}
    `;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[webhookDedup] ${provider}/${eventId} release failed:`, err.message);
  }
}

export async function markProcessed(provider, eventId, workspaceId = null) {
  if (!eventId) {
    // No event ID = legacy or test payload. Don't dedup; let it through.
    return true;
  }
  const mine = requestClaims.getStore() || null;
  let rows;
  try {
    // A claim taken inside a wrapped handler starts incomplete. One taken
    // anywhere else has nobody to stamp it later, so it is complete from
    // the start (the behaviour before claims had two states).
    //
    // On a conflict the existing claim is taken over only if it never
    // completed AND is older than any run could still be going.
    ({ rows } = await sql`
      INSERT INTO webhook_event_dedup (provider, event_id, workspace_id, completed_at)
      VALUES (${provider}, ${eventId}, ${workspaceId}, ${mine ? null : new Date().toISOString()})
      ON CONFLICT (provider, event_id) DO UPDATE
         SET processed_at = NOW()
       WHERE webhook_event_dedup.completed_at IS NULL
         AND webhook_event_dedup.processed_at < NOW() - (${String(TAKEOVER_AFTER_MINUTES)} || ' minutes')::interval
      RETURNING 1
    `);
  } catch (err) {
    // Dedup failure should not stop a real webhook from being
    // processed (worst case: we re-process; the existing app-level
    // idempotency guards still apply). Log + assume first-time.
    // eslint-disable-next-line no-console
    console.error(`[webhookDedup] ${provider}/${eventId} insert failed:`, err.message);
    return true;
  }
  if (rows.length > 0) {
    mine?.set(keyOf(provider, eventId), { provider, eventId });
    return true;
  }
  // Not ours. Either it was handled (answer 200), or an earlier delivery
  // holds it and has not finished: still running, or stopped part way a
  // moment ago. Answering "already handled" there is what used to lose
  // events, so ask the provider to send it again instead.
  let done = true;
  try {
    const cur = await sql`
      SELECT completed_at FROM webhook_event_dedup WHERE provider = ${provider} AND event_id = ${eventId}`;
    // Row gone = released between the two statements; treat like a held
    // claim so the provider retries into a clean slate.
    done = cur.rows.length > 0 && cur.rows[0].completed_at !== null;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[webhookDedup] ${provider}/${eventId} state read failed:`, err.message);
  }
  if (!done) throw new EventInFlightError(provider, eventId);
  return false;
}
