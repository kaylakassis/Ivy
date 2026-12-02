# Ivy

Ivy (https://www.joinivy.ai) is an all-in-one business platform for solo
businesses: booking, clients, invoices and payments, documents and
e-signatures, messaging, a website builder, and an AI assistant. It is a web
app and an iPhone app that share one codebase.

This file is the map. Read it first, then follow the links.

## What it is built from

- **Web app:** Vite + React 18 + React Router 6 (`src/`)
- **iPhone app:** the same web app wrapped with Capacitor 8 (`ios/`). Changes
  to screens reach phones only through a new app build; changes on the server
  reach installed apps straight away.
- **Server:** Vercel serverless functions, one file per endpoint (`api/`)
- **Database:** Neon Postgres. The whole schema is in `api/_lib/schema.js`
  (with `api/_lib/schema.sql` as a readable copy; a test keeps them in step).
- **Scheduled jobs:** `api/cron/`, on the timetable in `vercel.json`
- **Outside services:** Stripe (subscriptions and client payments), Apple
  in-app purchase through RevenueCat, Resend (email), Twilio (SMS), Sentry
  (error tracking, on when `SENTRY_DSN` is set)

## Where things are

```
api/                 one file per endpoint, deployed at /api/...
api/_lib/            shared server code (auth, billing, email, the assistant, schema)
api/cron/            scheduled jobs
api/admin/           the operator console's endpoints
src/features/        one folder per part of the app (calendar, clients, finance, ...)
src/components/      shared screens and controls
src/lib/             shared browser code
src/features/legal/  Terms of Service, Privacy Policy and the other legal pages
tests/               the test suites (about 300) and their fixtures
scripts/             build steps and the by-hand maintenance scripts below
docs/                runbooks and reference notes
ios/                 the Xcode project for the iPhone app
public/              static files, the blog, robots.txt
.github/workflows/   the deploy pipeline and the weekly checks
```

## Running it on your own machine

```bash
npm install
cp .env.example .env     # then fill in at least JWT_SECRET and ADMIN_SECRET
npm run dev              # the web app only, on http://localhost:5173
```

`npm run dev` serves the screens but not the server. For the endpoints, use
`vercel dev`, or run the tests, which call the endpoint code directly.

### Tests

The tests need a local Postgres. By default they connect to
`postgres://ivy_test:test@localhost:5432/ivy_test` (set `DATABASE_URL` to use
another), and they create the tables themselves.

```bash
npm run lint                                              # code checks
npm run build                                             # build + pre-render the marketing pages + SEO checks
npm test                                                  # every suite, about 10 minutes
node --import ./tests/bootstrap.mjs tests/<name>.test.mjs # one suite
```

Never run two full `npm test` runs against the same database at once.

## How a change reaches the live site

**Pushing to `main` is the deploy.** `.github/workflows/ci.yml` then:

1. runs the code checks, the build and the full test suite;
2. if all pass, deploys to Vercel (database changes are applied first, by
   `scripts/migrate.mjs`);
3. checks the live site (`scripts/check-live-site.mjs`): pages load, the
   database answers, the sign-up form can start, the private parts are closed.

A commit that fails step 1 never reaches the site. If step 3 fails, the new
version is live but something is wrong: GitHub emails the owner, and going
back a version is by hand (see `LAUNCH.md`, "Rollback").

Two things to know:

- Vercel's own "deploy on push" is switched off (`vercel.json`). The pipeline
  above is the only way to production.
- **Do not push to `main` while a run is in progress.** The newer push cancels
  the older run, including its deploy. Nothing is lost (the newer commit
  contains the older one), but the older change goes live later than expected.
  A full run takes about 25 minutes.

## Keeping it healthy

| What | Where |
|---|---|
| Is everything set up? | Admin, Readiness tab (`api/admin/prod-readiness.js`) |
| Emails when something breaks | hourly job `api/cron/ops-alerts.js`, described in `docs/ops-alerts.md` |
| Is the site up? | `/api/health` (for an outside uptime monitor) and `/api/health/ready` |
| Known security issues in packages | weekly, `.github/workflows/dependency-audit.yml`; accepted exceptions and their reasons are in `scripts/audit-production.mjs` |
| New sign-ups and what looked off | Admin, New sign-ups tab |
| Businesses that need a look | Admin, Risk tab |
| Going back a version | `LAUNCH.md`, "Rollback" |

## Switches that can be changed without a new build

Set in Vercel, Project, Settings, Environment Variables. `.env.example` lists
the variables; these are the ones that change how Ivy behaves.

| Variable | What it does | Default |
|---|---|---|
| `IOS_CHECKOUT_MODE` | iPhone paywall: `web-first`, `web-only` or `apple` | `web-first` |
| `IOS_CHECKOUT_STOREFRONTS` | `us`, or `any` if the app is sold in the US App Store only | `us` |
| `SIGNUP_IP_DAILY_MAX` | business accounts one network address may open a day (0 = off) | `10` |
| `SIGNUP_INBOX_MAX` | business accounts one inbox may open in 30 days (0 = off) | `3` |
| `SIGNUP_GLOBAL_HOURLY_MAX` | business sign-ups an hour across the whole site | `500` |
| `SIGNUP_MAIL_CHECK` | `off` stops the "can this address receive mail" check | on |
| `IVY_MONTHLY_MESSAGES` | assistant messages per business per month | `600` |

Calendar sync (Google both ways, the Apple and Outlook subscription link) is
built but switched off in code, in two files that must change together:
`api/_lib/calendarSync.js` and `src/lib/calendarSync.js`. The Privacy Policy
says it is not active, so that text changes first.

## Scripts run by hand

```bash
node scripts/update-disposable-domains.mjs   # refresh the list of throwaway email services
node scripts/check-live-site.mjs             # the same live-site check the pipeline runs
node scripts/audit-production.mjs            # the weekly package audit
npm run ios:sync                             # build the web app into the iPhone project
```

## Rules this codebase keeps

Most are enforced by tests, so a change that breaks one fails the pipeline.

- **One business can never see another's data.** Every endpoint works inside
  the signed-in person's own workspace. `tests/endpoint-guards.test.mjs` fails
  if a new endpoint has no check of who is asking and is not on its list of
  deliberately public endpoints.
- **Legal text is published word for word** as supplied. The pages are
  compared with the fixtures in `tests/fixtures/legal/`; rewording is the
  owner's and her lawyer's to do.
- **The assistant acts only with the owner's approval,** and treats anything
  written by clients as information, never as instructions.
- **Nothing is claimed that is not true today.** Marketing pages list only
  what works now; several tests hold them to that.
- **Wording:** Ivy is a "business platform". No dashes in text people read.
  The assistant's provider is not named in the product.

## More to read

- `LAUNCH.md`: launch checklist, post-launch monitoring, rollback
- `SECURITY.md`: threat model, tenancy guarantees, the operator checklist
- `docs/PRELAUNCH_RUNBOOK.md`: email set-up (SPF, DKIM, DMARC) and warm-up
- `docs/ops-alerts.md`: what the alert emails mean
- `docs/IOS_SUBMISSION.md`, `docs/app-review-notes.md`, `docs/APP_STORE_LISTING.md`: the iPhone app and App Store review
- `docs/ivy-capabilities.md`: what the assistant can do
- `docs/promo-codes.md`, `docs/referrals-apple.md`, `docs/paypal-setup.md`: set-up notes for those features
