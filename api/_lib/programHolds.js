// Programs: a place held while a checkout is open.
//
// A cohort can have a seat limit and a code can have a use limit ("first
// 10"). Both were checked when a checkout OPENED and never again, and a
// checkout stayed payable for a day. So on a launch morning fifteen people
// could open the checkout for a ten-seat cohort, or for a ten-use code,
// inside the same few minutes, and all fifteen could pay.
//
// Now opening a checkout for anything with a limit takes a hold on one
// place, and a place that is held counts as taken for everyone else. The
// checkout itself is shortened to CHECKOUT_MINUTES (the payment provider's
// minimum is 30), so a hold is never needed for longer than that plus a
// little time for the payment to be reported. When the payment lands the
// hold is dropped in the same step that records the member or the use;
// when the buyer walks away it simply runs out.
//
// No lock and no transaction (each query here is its own connection): a
// request writes its own hold FIRST and counts afterwards, and backs out
// if the count is over the limit. Two requests racing for the last place
// can therefore both back out, never both go through; each tries again a
// moment later, a random beat apart, so in practice one of them gets it.
import { createHash } from 'node:crypto';
import { sql } from './db.js';
import { networkOfIp } from './rate-limit.js';

export const CHECKOUT_MINUTES = 31;
// A hold costs nothing: a name and an email, no payment. So one network
// address may hold places in one program for this many different buyers
// at a time (a couple signing up together is two). Without it a single
// visitor typing a new email each time could hold every seat of a cohort,
// or every use of a code, for as long as they kept it up, and nobody
// could buy.
export const HOLDS_PER_ADDRESS = 2;
export const TOO_MANY_HOLDS = 'You already have checkouts open for this program. Finish one of them, or try again in about 40 minutes.';

// What a hold remembers about who took it: a short hash of the network
// (one IPv4 address, or the /64 an IPv6 customer is handed), never the
// address itself. null when the address is not known.
export function holderKeyFor(ip) {
  const net = networkOfIp(ip);
  if (!net || net === 'unknown') return null;
  return createHash('sha256').update(`program-hold:${net}`).digest('hex').slice(0, 32);
}

// Different buyers this address is holding places for in this program,
// not counting `clientId`.
async function heldBySameAddress(programId, holderKey, clientId) {
  return (await sql`
    SELECT COUNT(DISTINCT client_id)::int AS n FROM program_checkout_holds
     WHERE program_id = ${programId} AND holder_key = ${holderKey} AND client_id <> ${clientId} AND expires_at > NOW()`).rows[0]?.n || 0;
}
// How long a hold outlives its checkout, for a payment made in the last
// minute to be reported.
const HOLD_GRACE_MINUTES = 9;
// A bank debit takes days to settle (or bounce). The place stays held.
const PENDING_DEBIT_DAYS = 10;
// A subscription whose first payment is still being confirmed is given up
// on by the payment provider after 23 hours.
const PENDING_SUBSCRIPTION_HOURS = 24;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (s) => (UUID_RE.test(String(s || '')) ? String(s).toLowerCase() : null);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// Members who count against a cohort's seats (the same rule its list uses).
export async function cohortMembers(cohortId) {
  return (await sql`
    SELECT COUNT(*)::int AS n FROM program_enrollments e
     WHERE e.cohort_id = ${cohortId} AND e.status IN ('active','past_due')
       AND (e.expires_at IS NULL OR e.expires_at > NOW())`).rows[0]?.n || 0;
}

// Other people's live holds on one limit. Several open checkouts by the
// same person are one person.
async function heldByOthers(kind, limitId, clientId) {
  return (await sql`
    SELECT COUNT(DISTINCT client_id)::int AS n FROM program_checkout_holds
     WHERE kind = ${kind} AND limit_id = ${limitId} AND client_id <> ${clientId} AND expires_at > NOW()`).rows[0]?.n || 0;
}

// Holds one place for this buyer. `taken` answers how many places are
// really used (members, or recorded uses of a code).
//   { ok: true, id }        held; pass the id to dropHolds if the checkout
//                           is not opened after all
//   { ok: false, full }     full: true = really used up; false = the rest
//                           are held by people who are checking out now
//   { ok: false, tooMany: true }   this address already holds places for
//                           HOLDS_PER_ADDRESS other buyers (holderKey)
export async function holdPlace({ kind, limitId, limit, taken, workspaceId, programId, clientId, holderKey = null }) {
  const max = Number(limit);
  let full = false;
  if (holderKey && await heldBySameAddress(programId, holderKey, clientId) >= HOLDS_PER_ADDRESS) {
    return { ok: false, full: false, tooMany: true };
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(60 + Math.random() * 340);
    await sql`DELETE FROM program_checkout_holds WHERE kind = ${kind} AND limit_id = ${limitId} AND expires_at <= NOW()`;
    const mine = (await sql`
      INSERT INTO program_checkout_holds (workspace_id, program_id, client_id, kind, limit_id, holder_key, expires_at)
      VALUES (${workspaceId}, ${programId}, ${clientId}, ${kind}, ${limitId}, ${holderKey},
              NOW() + (${String(CHECKOUT_MINUTES + HOLD_GRACE_MINUTES)} || ' minutes')::interval)
      RETURNING id`).rows[0];
    let used; let others;
    try {
      others = await heldByOthers(kind, limitId, clientId);
      used = await taken();
    } catch (e) {
      // Could not count: do not leave a hold behind for a checkout that
      // will not open.
      await dropHolds([mine.id]).catch(() => {});
      throw e;
    }
    if (used + others + 1 <= max) return { ok: true, id: mine.id };
    await dropHolds([mine.id]);
    full = used >= max;
    if (full) break;
  }
  return { ok: false, full };
}

// Gives back holds taken for a checkout that did not open.
export async function dropHolds(ids) {
  const list = (ids || []).map(uuid).filter(Boolean);
  if (!list.length) return 0;
  return (await sql`DELETE FROM program_checkout_holds WHERE id = ANY(${list}::uuid[])`).rowCount || 0;
}

// What a checkout or a subscription says it was for (its metadata).
function limitsOf(metadata, extraClientIds = []) {
  const md = metadata || {};
  const clients = [...new Set([md.client_id, ...extraClientIds].map(uuid).filter(Boolean))];
  return { clients, cohortId: uuid(md.cohort_id), couponId: uuid(md.coupon_id) };
}

// The payment landed (the member or the use is recorded and counts from
// now on) or it failed for good: the buyer's holds are no longer needed.
// Call it AFTER the member or the use has been written, so there is no
// moment when the place counts as free.
export async function releaseProgramHolds({ workspaceId, metadata, clientIds = [] }) {
  const { clients, cohortId, couponId } = limitsOf(metadata, clientIds);
  if (!workspaceId || !clients.length || (!cohortId && !couponId)) return 0;
  return (await sql`
    DELETE FROM program_checkout_holds
     WHERE workspace_id = ${workspaceId} AND client_id = ANY(${clients}::uuid[])
       AND ((kind = 'cohort' AND limit_id = ${cohortId}::uuid) OR (kind = 'coupon' AND limit_id = ${couponId}::uuid))`).rowCount || 0;
}

// The buyer finished the checkout but the money has not arrived yet (a
// bank debit, or a subscription's first payment still being confirmed):
// keep their place until it does or fails.
export async function keepProgramHolds({ workspaceId, metadata, clientIds = [], pending = 'debit' }) {
  const { clients, cohortId, couponId } = limitsOf(metadata, clientIds);
  if (!workspaceId || !clients.length || (!cohortId && !couponId)) return 0;
  const hours = pending === 'subscription' ? PENDING_SUBSCRIPTION_HOURS : PENDING_DEBIT_DAYS * 24;
  return (await sql`
    UPDATE program_checkout_holds
       SET expires_at = GREATEST(expires_at, NOW() + (${String(hours)} || ' hours')::interval)
     WHERE workspace_id = ${workspaceId} AND client_id = ANY(${clients}::uuid[]) AND expires_at > NOW()
       AND ((kind = 'cohort' AND limit_id = ${cohortId}::uuid) OR (kind = 'coupon' AND limit_id = ${couponId}::uuid))`).rowCount || 0;
}
