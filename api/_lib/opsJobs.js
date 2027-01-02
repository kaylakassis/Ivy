// One-time jobs the operator runs after an update, from the command line
// (scripts/hide-saved-cards-from-checkout.mjs, scripts/rehome-course-files.mjs)
// or from Admin > Readiness (api/admin/one-off-jobs.js).
//
// Why they can run from Admin. Both need the production database and keys.
// Those are stored so that they cannot be read back out of the hosting
// settings, which is right, and means a script on the operator's own
// machine cannot be given them. The server already has them.
//
// A request has to answer within its time limit, and either job can take
// longer than that for a large business, so each job here runs in pieces:
// it is given a `deadline`, stops when it has passed, and returns a
// `cursor` that says where to carry on. Every piece does at least one unit
// of work, so a run always moves forward. Both jobs are safe to run again:
// a second run finds nothing to do.
import { copy, head } from '@vercel/blob';
import { sql } from './db.js';
import { loadStripeCreds } from './stripeCreds.js';
import { hideSavedCardsForWorkspace } from './savedCards.js';
import { rehomeCourseFiles } from './courseFileMove.js';

// ── Saved cards off Stripe's payment pages ──────────────────────────────
// What the job is for is written up in the script and in savedCards.js.
const CARD_KEYS = ['customers', 'notFound', 'cards', 'alreadyHidden', 'toHide', 'hidden', 'failed'];
export const emptyCardTotals = () => ({ businesses: 0, skipped: 0, unreachable: 0, badKey: 0, blind: 0, customers: 0, notFound: 0, cards: 0, alreadyHidden: 0, toHide: 0, hidden: 0, failed: 0 });

// One piece of the sweep. cursor: null to start, else what the piece
// before returned. Returns { total, cursor } where cursor is null when
// every business has been looked at.
//   cursor = { workspaceId, afterCustomerId, partial }
//   partial: what has been counted so far for the business the piece
//   stopped inside, so the verdict on that business is given on all of it.
export async function sweepSavedCards({ apply = false, onlyWorkspace = null, allowTestKey = false, verbose = false, cursor = null, deadline = null, log = () => {} } = {}) {
  const total = emptyCardTotals();
  const from = cursor?.workspaceId ? String(cursor.workspaceId) : null;
  const { rows } = onlyWorkspace
    ? await sql`
        SELECT DISTINCT workspace_id FROM clients
         WHERE workspace_id = ${onlyWorkspace} AND stripe_customer_id IS NOT NULL`
    : await sql`
        SELECT DISTINCT workspace_id FROM clients
         WHERE stripe_customer_id IS NOT NULL
           AND (${from}::uuid IS NULL OR workspace_id >= ${from}::uuid)
         ORDER BY workspace_id`;
  const timeUp = () => deadline && Date.now() >= deadline;
  for (let i = 0; i < rows.length; i += 1) {
    const workspaceId = String(rows[i].workspace_id);
    // Between businesses, never before the first one of a piece.
    if (i > 0 && timeUp()) return { total, cursor: { workspaceId, afterCustomerId: null, partial: null } };
    const resumed = from === workspaceId && cursor?.afterCustomerId ? cursor : null;
    let creds;
    try {
      creds = await loadStripeCreds(workspaceId);
    } catch (err) {
      // Stripe disconnected since: its customers cannot be reached, and no
      // checkout can be made for them either.
      total.skipped += 1;
      if (verbose) log(`  ${workspaceId}: skipped (${err.code || err.message})`);
      continue;
    }
    // A test key cannot see live customers: every one reads "not found",
    // which would look exactly like "nothing to change".
    if (!allowTestKey && /^(sk|rk)_test_/.test(String(creds.secretKey || ''))) {
      total.blind += 1;
      log(`  ${workspaceId}: NOT LOOKED AT, a test Stripe key is loaded (use the live key, or --allow-test-key for a sandbox)`);
      continue;
    }
    const r = await hideSavedCardsForWorkspace({
      workspaceId, creds, apply, deadline,
      afterCustomerId: resumed ? resumed.afterCustomerId : null,
      onCard: verbose ? (c) => log(`    ${workspaceId} ${c.customerId} ${c.brand || 'card'} ending ${c.last4 || '????'}`) : null,
    });
    for (const k of CARD_KEYS) total[k] += r[k];
    // The whole business so far, this piece and the ones before it.
    const whole = {};
    for (const k of CARD_KEYS) whole[k] = r[k] + (Number(resumed?.partial?.[k]) || 0);
    for (const e of r.errors) log(`    ! ${workspaceId} ${e}`);
    if (r.stoppedAfter) return { total, cursor: { workspaceId, afterCustomerId: r.stoppedAfter, partial: whole } };
    // Stripe refused the account itself, so the sweep stopped at once
    // instead of asking again for every customer. Said once per business.
    if (r.unreachable) {
      if (r.unreachable.status === 401) {
        // The key itself is not valid: nothing can be read for anyone.
        total.badKey += 1;
        log(`  ${workspaceId}: NOT LOOKED AT, Stripe did not accept the key (${r.unreachable.message})`);
      } else {
        // This key may not act on this account any more (disconnected on
        // Stripe's side). No checkout can be made on it either, so its
        // saved cards cannot be offered to anyone.
        total.unreachable += 1;
        log(`  ${workspaceId}: could not be reached, ${r.unreachable.customersLeft} customers not looked at (${r.unreachable.message})`);
      }
      continue;
    }
    total.businesses += 1;
    // Stripe knows none of this business's customers: the wrong key, the
    // wrong mode or the wrong account, not a business with nothing to do.
    if (whole.customers > 0 && whole.notFound === whole.customers) {
      total.blind += 1;
      log(`  ${workspaceId}: NOT LOOKED AT, Stripe has none of its ${whole.customers} customers (wrong key, mode or account?)`);
    }
    if (whole.toHide || whole.failed) {
      log(`  ${workspaceId}: ${whole.cards} cards on ${whole.customers} customers, ${whole.toHide} to change`
        + (apply ? `, ${whole.hidden} changed` : '') + (whole.failed ? `, ${whole.failed} FAILED` : ''));
    }
  }
  return { total, cursor: null };
}

// The closing lines, and whether the run can be trusted. An account that
// cannot be reached is not a failure of the run: the businesses that could
// be reached were all handled. It is one when the key was refused, or when
// not a single business could be reached (then it is the key or the
// platform, not the businesses).
export function savedCardsSummary(total, apply) {
  const noneReached = total.unreachable > 0 && total.businesses === 0;
  const blind = total.blind + total.badKey + (noneReached ? total.unreachable : 0);
  const lines = [
    `Businesses looked at: ${total.businesses} (skipped, Stripe not connected: ${total.skipped}; Stripe account could not be reached: ${total.unreachable})`,
    `Customers: ${total.customers}   Not found in Stripe: ${total.notFound}   Cards: ${total.cards}   Already off payment pages: ${total.alreadyHidden}`,
    apply
      ? `Changed to "limited": ${total.hidden} of ${total.toHide}   Failed: ${total.failed}`
      : `Would change to "limited": ${total.toHide}   Could not read: ${total.failed}`,
  ];
  if (blind) lines.push(`NOT A CLEAN RUN: ${blind} business${blind === 1 ? '' : 'es'} could not really be looked at (see above).`);
  return { lines, clean: !(total.failed || blind) };
}

// ── Course lesson files to new storage addresses ────────────────────────
// What the job is for is written up in courseFileMove.js.
export const emptyCourseTotals = () => ({ lessons: 0, lessonsToMove: 0, files: 0, alreadyMoved: 0, foreign: 0, copied: 0, lessonsMoved: 0, changedMeanwhile: 0, failed: 0 });

// The copy is made by storage itself: no file passes through the server.
export function blobCopier(token) {
  return async function copyFile(fromUrl, toPathname) {
    const info = await head(fromUrl, { token });
    const made = await copy(fromUrl, toPathname, { access: 'public', token, addRandomSuffix: false, contentType: info.contentType });
    return made.url;
  };
}

// What the Admin endpoint copies with. An object so that tests can put a
// stand-in here: the storage library does not go through global fetch.
export const storage = { copier: blobCopier };

// One piece. cursor: null to start, else the lesson id the piece before
// returned. Returns { total, cursor }, cursor null when every lesson was read.
export async function moveCourseFiles({ apply = false, onlyWorkspace = null, copyFile, cursor = null, deadline = null, log = () => {} } = {}) {
  const t = await rehomeCourseFiles({ apply, workspaceId: onlyWorkspace, copyFile, log, afterId: cursor || null, deadline });
  const total = emptyCourseTotals();
  for (const k of Object.keys(total)) total[k] = t[k] || 0;
  return { total, cursor: t.nextCursor || null };
}

export function courseFilesSummary(total, apply) {
  const lines = [
    `Lessons read: ${total.lessons}`,
    `Lessons with files to move: ${total.lessonsToMove} (${total.files} files)`,
    `Files already moved: ${total.alreadyMoved}`,
  ];
  if (total.foreign) lines.push(`Files left alone (not this business's own file in Ivy's storage): ${total.foreign}`);
  if (apply) {
    lines.push(`Files copied: ${total.copied}`);
    lines.push(`Lessons now on new addresses: ${total.lessonsMoved}`);
    if (total.changedMeanwhile) lines.push(`Lessons edited while this ran (run again for these): ${total.changedMeanwhile}`);
    if (total.failed) lines.push(`Lessons that FAILED and were left as they are: ${total.failed}`);
  }
  return { lines, clean: !(apply && (total.failed || total.changedMeanwhile)) };
}
