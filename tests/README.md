# tests

End-to-end tests that run the real API handlers against a local Postgres
instead of Neon. The handlers are unchanged - a loader hook redirects
`@neondatabase/serverless` to a `pg`-backed shim at import time.

## Prerequisites

1. Local Postgres 14+ running on `localhost:5432`
2. A test database + role:
   ```sql
   CREATE ROLE ivy_test WITH LOGIN PASSWORD 'test' CREATEDB;
   CREATE DATABASE ivy_test OWNER ivy_test;
   ```
3. `pg` installed: `npm install pg --no-save` (or add to devDependencies)

## Running

```bash
# Behavior tests for the email-prefs layer (~1s)
node --import ./tests/bootstrap.mjs ./tests/email-prefs.test.mjs

# Lifecycle email flow tests (cancellation, reschedule, subscription, ...)
node --import ./tests/bootstrap.mjs ./tests/email-flows.test.mjs

# Quick smoke: signup → onboarding → notifications PATCH round-trip
node --import ./tests/bootstrap.mjs ./tests/smoke-runner.mjs
```

Override `DATABASE_URL` via env if your Postgres lives elsewhere; the
bootstrap defaults are minimal.

## Files

| File                    | What it does                                                 |
|-------------------------|--------------------------------------------------------------|
| `bootstrap.mjs`         | Registers the loader hook + sets minimal test env vars       |
| `_lib/outbound.mjs`     | Keeps every test off the internet: answers email here, lets a test answer other hosts, fails a suite that reaches an unanswered one |
| `loader.mjs`            | ESM resolver hook - rewrites `@neondatabase/serverless` URL  |
| `neon-shim.mjs`         | `neon(url, opts)` factory backed by `pg.Client`              |
| `email-prefs.test.mjs`  | 34 assertions over `userAllowsEmail` / `clientAllowsEmail` / `sendEmail*` wrappers + `/me/bookings` PHI redaction |
| `email-flows.test.mjs`  | 12 assertions exercising every new lifecycle helper end-to-end |
| `smoke-runner.mjs`      | Signup + onboarding + notifications PATCH round-trip          |

## What "passing" proves

- `SCHEMA_SQL` applies idempotently against a fresh DB (the multi-pass
  migrator at `api/_lib/ensureSchema.js` resolves cross-table
  dependencies in two passes)
- Every new email helper (`notifyBookingCancellation`,
  `notifyBookingRescheduled`, `notifyInvoicePaid`, `notifyInvoiceOverdue`,
  `notifySubscription*`) runs its DB queries + reaches the Resend
  transport without throwing
- The prefs gate at `sendEmailToClient` / `sendEmailToUser` /
  `sendEmailToClientByAddress` correctly mutes opted-out recipients
- `CRITICAL_EMAIL_TYPES` bypass the prefs gate
- Server-side redaction on `/api/me/bookings` strips notes + attachments
  when `completion_log[date].visibleToClient = false`
- The new `/api/cron/invoice-overdue` cron picks up overdue invoices,
  scans them, and stamps `last_overdue_reminder_at`

## What's NOT covered

- Real Resend delivery. No test reaches the email provider: the request
  is answered inside the test process as sent, and the email is kept in
  `outbound.emails` (see below)
- Real Stripe webhooks (signature verification is bypassed in tests by
  exercising the helper functions directly, not the webhook handler)
- Real push notifications (no VAPID keys configured)
- UI behavior (frontend has no automated coverage yet)

## Tests do not reach the internet

`bootstrap.mjs` installs `tests/_lib/outbound.mjs` before any test code
runs. A request to anything other than this machine is then handled like
this:

- **Email** is answered as sent, and kept. Read it with
  `outbound.emails`. Set `outbound.refuseEmail = true` for a test about a
  send that fails.
- **Any other host** needs an answer from the test:
  `outbound.answer('api.stripe.com', (url, init) => ({ status: 401, body: {...} }))`.
  `outbound.calls` lists what was asked.
- **A host nothing answers** fails like a dead network, and the suite ends
  as failed with a line naming the request, even if every check passed.

A test that assigns its own `globalThis.fetch` still replaces all of this
while its function is in place. `TEST_ALLOW_NETWORK=1` lets unanswered
hosts through, for the rare script that is meant to call a real service.
