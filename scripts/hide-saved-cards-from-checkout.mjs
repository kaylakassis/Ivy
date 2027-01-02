// One-off: take every saved card off Stripe's payment pages.
//
// Why. A card saved through Checkout in setup mode (automatic payments, the
// portal's "save a card", the booking page's card on file) is marked
// allow_redisplay=always by Stripe. A payment page offers such a card back,
// "Pay with .... 4242", one click, to whoever opened a checkout that has the
// customer attached. Ivy never needs that: saved cards are charged from our
// own buttons, off-session, which works the same on a "limited" card (checked
// in test mode). New cards are limited as they are saved; this script does
// the cards saved before that.
//
// What it does. For every business with Stripe connected, for every Stripe
// customer on one of its client rows, it lists the customer's cards and turns
// any "always" card to "limited". Nothing else on the card, the customer or
// the client changes. No card is removed and no one is charged. Running it
// twice is harmless: the second run finds nothing to do.
//
// DRY RUN BY DEFAULT. Without --apply it only reads and reports.
//
//   node scripts/hide-saved-cards-from-checkout.mjs                 # report only
//   node scripts/hide-saved-cards-from-checkout.mjs --workspace <id> # one business, report only
//   node scripts/hide-saved-cards-from-checkout.mjs --apply          # make the change
//   node scripts/hide-saved-cards-from-checkout.mjs --verbose        # list each card (brand + last 4)
//
// It fails (exit 1) rather than report a clean run when it could not really
// look: a TEST Stripe key is loaded (Stripe then answers "not found" for
// every live customer), or Stripe knows none of a business's customers.
// --allow-test-key is for trying it against a sandbox on purpose.
//
// Needs the production environment (DATABASE_URL, the Stripe platform key,
// SECRETS_KEY), the same variables the app runs with. Where those cannot be
// read out of the hosting settings, run it from Admin > Readiness instead:
// the same code (api/_lib/opsJobs.js) behind two buttons.
import { sweepSavedCards, savedCardsSummary } from '../api/_lib/opsJobs.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const verbose = args.includes('--verbose');
const allowTestKey = args.includes('--allow-test-key');
const wsAt = args.indexOf('--workspace');
const onlyWorkspace = wsAt >= 0 ? args[wsAt + 1] : null;
if (wsAt >= 0 && !/^[0-9a-f-]{36}$/i.test(String(onlyWorkspace || ''))) {
  console.error('--workspace needs a workspace id');
  process.exit(2);
}

async function main() {
  console.log(apply
    ? 'APPLY: saved cards that payment pages would offer are being turned to "limited".'
    : 'DRY RUN: nothing is changed. Add --apply to make the change.');
  // No deadline from the command line: one piece does everything.
  const { total } = await sweepSavedCards({ apply, onlyWorkspace, allowTestKey, verbose, log: (line) => console.log(line) });
  const { lines, clean } = savedCardsSummary(total, apply);
  console.log('');
  for (const line of lines) console.log(line);
  process.exit(clean ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });
