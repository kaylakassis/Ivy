// Postgres schema as a JS module string. Imported by api/admin/migrate.js so the
// schema travels inside the function bundle (Vercel doesn't include non-JS files
// by default). Keep schema.sql in sync as a human-readable mirror.
//
// Apply once after deploy via:
//   POST /api/admin/migrate  -H "x-admin-secret: $ADMIN_SECRET"
//
// Requires Postgres 13+ for built-in gen_random_uuid() (Neon runs 16).

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_id);

-- password_changed_at lets requireUser invalidate every JWT issued
-- before the timestamp - used by reset-password.js so a compromised
-- session can't outlive a password change. Stateless JWTs can't be
-- revoked individually; this stamp is the single source of truth for
-- "the password is newer than your token, log in again".
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

-- Soft-delete grace window. account/delete sets deleted_at + mangles
-- the email (appending +deleted-<id>) to free the original address for
-- re-signup. requireUser rejects rows with deleted_at set so a stolen
-- session is dead the moment the owner deletes. db-prune.js hard-deletes
-- after 30 days, at which point CASCADE drops workspaces + everything
-- under them. Lets us undo an accidental delete within the window.
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- Privacy Policy versioning. Same shape as terms_version: bump the
-- CURRENT_PRIVACY_VERSION constant in api/_lib/legal.js when /privacy
-- changes substantively + every existing user gets force-re-prompted.
-- legal_acceptances captures the full audit trail (document='privacy').
ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_version TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_accepted_at TIMESTAMPTZ;

-- TOTP / two-factor authentication. Owners opt in from Account ->
-- Security. The secret is encrypted at rest via api/_lib/secrets.js
-- (same AES-256-GCM the Stripe/Google credentials use). enrolled_at
-- is NULL until the owner verifies their first code - until then the
-- secret is "pending" and login isn't gated. backup_codes_hashed is
-- a JSONB array of SHA-256 hashes of the 10 single-use recovery codes
-- shown once at enrollment.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enrolled_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_backup_codes_hashed JSONB;
-- An authenticator setup that has been started but not confirmed yet. It
-- waits here; the secret and backup codes above (the ones sign-in uses)
-- are only replaced once a code from the new setup is accepted
-- (api/auth/totp/verify.js). Starting a setup therefore never weakens or
-- removes the protection already on the account.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_secret_encrypted TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_backup_codes_hashed JSONB;

-- In-app notification feed. push.js' notifyOwner / notifyClient INSERT
-- a row here BEFORE the push fanout so the bell + dropdown surface
-- every important event regardless of whether the user has push
-- enabled. Web push is opt-in (mobile Safari especially) - without
-- the feed, owners closing the tab lose every alert. read_at = NULL
-- counts as unread for the bell badge. tag is the same coalescing
-- key push uses so a re-fired notification (e.g. five new messages
-- from the same client) doesn't drown the feed. De-dupe is APPLICATION-level
-- (an UPDATE-by-(user_id, tag)-then-INSERT in push.js) — there is NO
-- UNIQUE(user_id, tag) DB constraint. db-prune trims rows > 60 days.
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT,
  title TEXT NOT NULL,
  body TEXT,
  url TEXT,
  tag TEXT,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_recent
  ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON notifications(user_id, created_at DESC) WHERE read_at IS NULL;
-- Partial index for the subscription-dunning cron (api/cron/subscription-
-- dunning.js). It scans for subscription_status = 'past_due' rows every
-- day; without this index that's a full table scan that gets worse with
-- every new workspace. Partial keeps the index tiny - only past_due rows
-- live in it (a small fraction of total workspaces).
CREATE INDEX IF NOT EXISTS idx_workspaces_subscription_status_past_due
  ON workspaces(subscription_past_due_since)
  WHERE subscription_status = 'past_due';
-- Tracks first-run onboarding completion so we know whether to route the
-- owner to /onboarding or straight to /dashboard. Self-correcting backfill:
-- any pre-existing workspace that already has clients or services is marked
-- onboarded so existing users don't get bumped through the wizard.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS onboarded_at TIMESTAMPTZ;
-- Owner turned auto-renew off (Stripe cancel_at_period_end, Apple CANCELLATION)
-- but keeps access until subscription_period_end. Lets the Account page say
-- "Cancelled, access until <date>" instead of "Renews in N days".
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS plan_ending_reminder_sent_at TIMESTAMPTZ;
-- 7-day data retention after a paid subscription lapses (api/_lib/dataRetention.js).
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS data_deletion_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS data_deletion_notice_sent_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS data_deletion_reminder_sent_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS data_purged_at TIMESTAMPTZ;
-- Daily-return streak (habit loop). streak_last_day is the last calendar day
-- (in the workspace timezone) the owner was active; streak_days is the current
-- consecutive-day count. Maintained by touchStreak() on the daily dashboard
-- load. Lives on the workspace because the day boundary is per-workspace tz.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS streak_days     INT NOT NULL DEFAULT 0;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS streak_last_day DATE;
-- Personal best (longest streak ever reached). Lets a broken streak become a
-- "beat your record" hook instead of a dead end. Maintained by touchStreak().
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS streak_best     INT NOT NULL DEFAULT 0;
-- One-shot guard for the out-of-app setup-completion nudge (api/cron/
-- setup-nudge.js) so an owner who finished the wizard but left a required
-- setup item open gets exactly one reminder.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS setup_nudge_sent_at TIMESTAMPTZ;
-- Once-per-day dedupe guards for the daily-return push loop (api/cron/
-- daily-return.js): a morning briefing push and an evening streak-at-risk push.
-- Compared against a >20h interval (not a same-day compare) so a DST fall-back
-- hour-repeat or a retried run can't double-send within one beat.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS briefing_push_last_sent_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS streak_push_last_sent_at   TIMESTAMPTZ;
-- First-win flow (api/_lib/firstWin.js). After onboarding Ivy drafts the
-- owner's booking link, website and first invoice from their real answers;
-- first_win_prepared_at stamps that pass (idempotent), first_win_seen_at
-- stamps the owner continuing past the "Your business is ready" cards, and
-- first_win_invoice_id points at the draft so the ready card can reopen it.
-- booking_link_shared_at marks the dashboard to-do done when the owner
-- copies or shares the link (before a booking ever lands).
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_win_prepared_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_win_seen_at     TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_win_invoice_id  UUID;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS booking_link_shared_at TIMESTAMPTZ;
-- One-time celebrations for the first REAL client booking and the first real
-- payment. *_celebrated_at is set exactly once (compare-and-set) when the
-- event happens, *_celebration holds what the dashboard says (client first
-- name, time, amount) and *_celebration_shown_at records that the dashboard
-- moment was displayed, so it can never repeat. Sample data never sets them.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_booking_celebrated_at       TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_booking_celebration         JSONB;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_booking_celebration_shown_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_payment_celebrated_at       TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_payment_celebration         JSONB;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS first_payment_celebration_shown_at TIMESTAMPTZ;

-- Business type - drives onboarding flow, sidebar (Calendar hidden
-- for product-only), dashboard tiles (orders vs bookings), and the
-- /book/:slug fallback (product-only workspaces get a "no
-- appointments - visit our shop" empty state). Default 'both' keeps
-- every existing workspace unaffected.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS business_type TEXT
  NOT NULL DEFAULT 'both';
DO $business_type_check$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'workspaces' AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%business_type%'
  ) THEN
    ALTER TABLE workspaces ADD CONSTRAINT workspaces_business_type_check
      CHECK (business_type IN ('service', 'product', 'both'));
  END IF;
END $business_type_check$;
UPDATE workspaces w SET onboarded_at = created_at
WHERE onboarded_at IS NULL
  AND (
    EXISTS (SELECT 1 FROM clients  WHERE workspace_id = w.id)
    OR EXISTS (SELECT 1 FROM services WHERE workspace_id = w.id)
  );

-- Subscription state. Owners need an active sub (or live trial) to use the
-- business app - the client portal is always free. Status mirrors Stripe's:
--   trialing | active | past_due | cancelled | inactive
-- New workspaces start trialing for 14 days. Existing workspaces get a
-- grace window so the rollout doesn't paywall anyone overnight.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS subscription_status    TEXT NOT NULL DEFAULT 'trialing';
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS trial_ends_at          TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '14 days');
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS subscription_period_end TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;

-- RevenueCat (Apple In-App Purchase) state. Apple requires that
-- subscriptions sold inside the iOS app go through StoreKit, not
-- Stripe - so an iOS customer's source-of-truth subscription lives at
-- Apple / RevenueCat, and the same workspace may have NEITHER a
-- Stripe customer nor a Stripe subscription. We discriminate with
-- subscription_source so dunning / portal / cancel flows route to the
-- right provider:
--
--   'stripe' (default): web purchaser. Stripe webhooks own state.
--   'apple':            iOS in-app purchaser. RevenueCat webhook
--                       (api/billing/revenuecat-webhook.js) owns state.
--                       Cancel happens in Apple's subscriptions UI;
--                       our Cancel button on iOS deep-links there.
--
-- revenuecat_user_id is RC's customer id (we use the workspace id as
-- their appUserID, so it's just the same workspace id round-tripped -
-- but we store what RC sends back in case they ever alias it).
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS subscription_source TEXT NOT NULL DEFAULT 'stripe';
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS revenuecat_user_id  TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS apple_product_id    TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS apple_original_transaction_id TEXT;
-- iap_customer_key: the business's secret purchase id, handed only to its
-- owner's signed-in app (1.0.8 and later). An event filed under it is
-- proven to come from the owner (api/_lib/iapIdentity.js).
-- apple_txn_proof: how the stored Apple purchase was tied to the business:
-- 'key' (under the secret id), 'legacy' (under the plain business id, so
-- unproven), NULL (stored before proofs were recorded; treated as proven).
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS iap_customer_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_iap_customer_key ON workspaces(iap_customer_key) WHERE iap_customer_key IS NOT NULL;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS apple_txn_proof TEXT;

-- Dunning state. subscription_past_due_since is stamped on the first
-- invoice.payment_failed webhook; cleared on payment_succeeded. The
-- subscription-dunning cron uses it to find workspaces past the
-- grace period and flip them to 'suspended'. Suspension blocks
-- write actions in the UI (gating layered in clientPortal.js +
-- handler-level guards) but keeps the account/billing surface
-- reachable so the owner can update their card.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS subscription_past_due_since TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS subscription_failed_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS subscription_suspended_at  TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS subscription_last_dunning_at TIMESTAMPTZ;

-- Funnel + win-back instrumentation. paywall_first_seen_at is stamped
-- the first time ensureActiveWorkspace denies for this workspace; used
-- as the dwell-window start for the win-back cron, and as the
-- signup→onboarding→paywall→customer drop-off signal. converted_at is
-- stamped the first time a workspace transitions to a paying status
-- (active / past_due) via billing/sync.js or the webhook; gives the
-- "did they convert?" leg of the funnel.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS paywall_first_seen_at TIMESTAMPTZ;
-- trial_started_at: stamped the first time a CARD-BACKED trial begins (Stripe
-- subscription enters 'trialing' via the billing webhook, or Apple
-- INITIAL_PURCHASE with an intro offer). Distinct from the legacy no-card
-- trial_ends_at default; this is the funnel step "paywall seen → trial started".
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS trial_started_at      TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS converted_at          TIMESTAMPTZ;

-- Win-back drip. The cron creates a one-time Stripe coupon + promo
-- code per lapsed workspace, stamps the row, and emails the offer.
-- winback_offer_sent_at being non-null is the "already offered, don't
-- re-offer" guard. winback_expires_at lets billing/checkout.js refuse
-- to apply an expired coupon (Stripe would error otherwise).
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS winback_offer_sent_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS winback_coupon_id     TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS winback_promo_code    TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS winback_expires_at    TIMESTAMPTZ;

-- Trial-ending reminder drip. One-shot stamps so each nudge in the
-- trial-ending sequence sends at most once per workspace: ~7 days out,
-- ~1 day out, and at expiry. The trial-reminders cron sweeps trialing
-- workspaces by trial_ends_at and stamps the matching column after
-- sending. Distinct from the win-back columns above: these fire DURING
-- the live trial; win-back fires only AFTER it lapses.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS trial_reminder_7d_sent_at    TIMESTAMPTZ;
-- The 2-day heads-up promised on the paywall ("two days before your trial
-- wraps up, we'll send a heads-up email"). Its own stamp column so it fires
-- exactly once, independently of the 7d/1d nudges.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS trial_reminder_2d_sent_at    TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS trial_reminder_1d_sent_at    TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS trial_expired_notice_sent_at TIMESTAMPTZ;

-- Post-onboarding walkthrough + aha-moment telemetry. Without these we
-- can measure paywall→trial but have no signal on whether the "Get my
-- booking link" aha CTA actually drives the first-booking activation
-- it's designed to produce. Each is stamped at most once per workspace
-- by api/onboarding/walkthrough.js; first-event wins, repeats are no-ops.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS walkthrough_started_at  TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS aha_cta_clicked_at      TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS aha_cta_skipped_at      TIMESTAMPTZ;

-- Weekly owner recap (cron: owner-weekly-recap.js). One email per
-- active-trialing-or-paid workspace per week, summarizing bookings,
-- revenue, new clients, overdue invoices, etc. for the prior 7 days.
-- Stamped to enforce a 6-day cooldown so a manually-triggered re-run
-- can't double-send within the same week.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS weekly_recap_last_sent_at TIMESTAMPTZ;

-- Powers the trial-reminders cron's daily scan: trialing workspaces
-- ordered by when the trial ends. Partial on the status so it stays
-- cheap as workspaces grows.
CREATE INDEX IF NOT EXISTS idx_workspaces_trial_reminders
  ON workspaces(trial_ends_at)
  WHERE subscription_status = 'trialing';

-- Partial index that powers the win-back cron's daily scan: candidates
-- are workspaces that have hit the wall, haven't been offered yet, and
-- aren't sponsored. Kept tight so the scan stays cheap as workspaces
-- grows.
CREATE INDEX IF NOT EXISTS idx_workspaces_winback_candidates
  ON workspaces(paywall_first_seen_at)
  WHERE winback_offer_sent_at IS NULL AND paywall_first_seen_at IS NOT NULL;
-- Update the column default for any future workspace inserts that bypass
-- the explicit value (e.g. raw SQL admin tooling).
ALTER TABLE workspaces ALTER COLUMN trial_ends_at SET DEFAULT (NOW() + INTERVAL '14 days');
-- One-time backfill for any workspace that existed before this column was
-- added (the DEFAULT only applies to inserts). Only touches trialing rows with
-- no end date — new signups are created 'incomplete' (card-backed trial model),
-- and existing trials already have a concrete trial_ends_at, so this is inert.
UPDATE workspaces SET trial_ends_at = NOW() + INTERVAL '14 days'
WHERE trial_ends_at IS NULL AND subscription_status = 'trialing';

CREATE TABLE IF NOT EXISTS websites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  handle TEXT UNIQUE,
  business_name TEXT,
  template TEXT NOT NULL DEFAULT 'clean',
  sections JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_domain TEXT,
  launched BOOLEAN NOT NULL DEFAULT FALSE,
  published_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_websites_handle ON websites(handle);

-- Multi-page sites + customization.
--
-- pages: ordered JSONB array of page objects. Each entry has:
--   id, slug, title, sections (array), in_nav (bool)
-- The legacy sections column above holds the HOME pages sections when
-- pages is empty (backward compat for sites that have not migrated).
-- New sites populate pages from day one with the home page having
-- slug = empty string (i.e. the root URL).
ALTER TABLE websites ADD COLUMN IF NOT EXISTS pages JSONB NOT NULL DEFAULT '[]'::jsonb;
-- Draft vs published separation. The editor auto-saves drafts into
-- sections/pages; these hold the snapshot served to the public, written
-- ONLY on Publish. Nullable so already-published sites fall back to the
-- live columns (COALESCE in publicSite.js) until their next Publish.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS published_sections JSONB;
ALTER TABLE websites ADD COLUMN IF NOT EXISTS published_pages JSONB;
-- Owner-supplied CSS injected into the rendered site. The public
-- renderer wraps it in a style tag inside the var()-themed site shell
-- so it scopes naturally to within the site wrapper.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS custom_css TEXT;
-- Optional font-pair override that takes precedence over the template's
-- font choices. Stored as a preset id; renderer maps to actual fonts.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS font_pair TEXT;
-- Site-level SEO. Per-page meta lives inside the pages JSONB blob
-- (metaTitle / metaDescription / ogImage on each page object). These
-- columns are the defaults the SSR endpoint uses when the page-level
-- override is empty.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS seo_title TEXT;
ALTER TABLE websites ADD COLUMN IF NOT EXISTS seo_description TEXT;
ALTER TABLE websites ADD COLUMN IF NOT EXISTS seo_og_image TEXT;
ALTER TABLE websites ADD COLUMN IF NOT EXISTS favicon_url TEXT;

-- Custom-domain attach status. NULL when no custom domain is set;
-- otherwise one of unverified / dns_pending / verified / failed.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS domain_status TEXT;
-- 301 redirects - array of { from, to }. Renderer checks this map
-- before doing the page-level resolution.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS redirects JSONB NOT NULL DEFAULT '[]'::jsonb;
-- Form destinations - array of { formId, type: 'email'|'webhook',
-- config: {...} }. The public form-submission endpoint routes inbound
-- submissions through these.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS form_destinations JSONB NOT NULL DEFAULT '[]'::jsonb;
-- Exit-intent popup + sticky CTA - single config objects each, applied
-- site-wide. Empty = disabled.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS exit_intent_popup JSONB;
ALTER TABLE websites ADD COLUMN IF NOT EXISTS sticky_cta JSONB;
-- Scheduled publish - when scheduled_publish_at <= NOW(), the cron
-- copies scheduled_pages → pages + clears these fields.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS scheduled_publish_at TIMESTAMPTZ;
ALTER TABLE websites ADD COLUMN IF NOT EXISTS scheduled_pages JSONB;

-- Version history: a snapshot row inserted on every Publish so owners
-- can roll back a bad release.
CREATE TABLE IF NOT EXISTS website_versions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  website_id  UUID NOT NULL REFERENCES websites(id) ON DELETE CASCADE,
  snapshot    JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_website_versions_site_time ON website_versions(website_id, created_at DESC);

-- Pageview analytics - one row per visit. UA classified into broad
-- buckets (mobile / desktop / bot) instead of stored verbatim to avoid
-- accidental PII. Referrer is truncated.
CREATE TABLE IF NOT EXISTS website_pageviews (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  website_id  UUID NOT NULL REFERENCES websites(id) ON DELETE CASCADE,
  page_slug   TEXT NOT NULL DEFAULT '',
  referrer    TEXT,
  ua_class    TEXT NOT NULL DEFAULT 'unknown',
  viewed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_website_pageviews_site_time ON website_pageviews(website_id, viewed_at DESC);

-- Form submissions - stored alongside the routed delivery so owners can
-- see what came in even when the destination fails.
CREATE TABLE IF NOT EXISTS website_form_submissions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  website_id  UUID NOT NULL REFERENCES websites(id) ON DELETE CASCADE,
  form_id     TEXT NOT NULL,
  payload     JSONB NOT NULL,
  delivered   BOOLEAN NOT NULL DEFAULT FALSE,
  delivery_err TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_website_form_submissions_site_time ON website_form_submissions(website_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_key_time ON rate_limits(key, attempted_at DESC);

-- cooldowns: "this may happen once, then not again until <until>". One row
-- per key, claimed with INSERT .. ON CONFLICT (key) DO UPDATE .. WHERE the
-- old claim has run out, which the database decides for one caller at a
-- time: of any number of requests arriving together exactly one gets the
-- claim (api/_lib/rate-limit.js claimCooldown). Used for the operator
-- email blast, where "at most one" and "not zero" both matter.
CREATE TABLE IF NOT EXISTS cooldowns (
  key TEXT PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  until TIMESTAMPTZ NOT NULL
);

-- How much file storage each business is using, as read from the file
-- store itself (api/_lib/storageAllowance.js). A cache, not a ledger: it is
-- read again when stale, so it cannot drift. bytes/files/measured_at are
-- the last read that reached the end of the folder (measured_at NULL: none
-- yet). scan_* is a read in progress on a folder too big for one go: where
-- it got to and what it has counted so far.
CREATE TABLE IF NOT EXISTS workspace_storage (
  workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  bytes BIGINT NOT NULL DEFAULT 0,
  files INTEGER NOT NULL DEFAULT 0,
  measured_at TIMESTAMPTZ,
  scan_cursor TEXT,
  scan_bytes BIGINT NOT NULL DEFAULT 0,
  scan_files INTEGER NOT NULL DEFAULT 0
);
-- The operator's own figure for one business, in GB. NULL = the default.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS storage_allowance_gb INTEGER;

-- Cached rollups for /api/admin/analytics. Without this, the admin
-- dashboard fires 23 parallel COUNT(*) queries on every pageview —
-- several of them full-table scans (users, workspaces, invoices, etc.).
-- At 100K+ rows per table that saturates DB CPU. The refresh cron
-- (api/cron/refresh-admin-analytics.js) computes the slow,
-- date-independent rollups every 15 min and writes a JSONB blob here;
-- the endpoint reads from this cache for those rollups and only fires
-- live queries for the date-range-dependent metrics (funnel cohorts,
-- onboarding aggregates, window revenue/churn). Single-row table by
-- design — we keep just the latest snapshot; the freshness timestamp
-- is surfaced in the response so the admin can see staleness.
CREATE TABLE IF NOT EXISTS admin_analytics_cache (
  key          TEXT PRIMARY KEY,
  value        JSONB NOT NULL,
  computed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
-- Last successful sign-in. Stamped by api/auth/login.js on each password
-- login (NOT impersonation - that's an admin acting as the user, not the
-- user logging in). Surfaced in the admin Users view so operators can see
-- who's actually returning.
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
-- Usage recency (retention). Unlike last_login_at (login only), last_active_at
-- is stamped by requireUser on ANY authenticated request, throttled to ≤1
-- write / 10 min / user. Powers DAU/WAU/MAU + the dormant-owner re-engagement
-- cron. dormant_nudge_sent_at is a one-shot-per-episode guard: set when the
-- re-engagement nudge fires, cleared when the owner returns (in the stamp path)
-- so a later dormancy episode can re-fire.
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
-- "Loving Ivy?" check-in (api/_lib/reviewPrompt.js): when we last asked,
-- the last answer and how many asks in a row went unanswered (backs the
-- cadence off from weekly to monthly so it never becomes noise).
ALTER TABLE users ADD COLUMN IF NOT EXISTS review_prompt_sent_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS review_prompt_answer TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS review_prompt_answered_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS review_prompt_unanswered INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS review_prompt_last_action TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS dormant_nudge_sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_users_last_active ON users(last_active_at);
-- Device fingerprints (sha256 of the user agent, capped) we've seen this
-- user sign in from. Powers the "new sign-in" security alert: a sign-in
-- from a fingerprint not in this list is treated as a new device. The
-- FIRST tracked sign-in just seeds the baseline silently (no alert), so
-- neither fresh signups nor the rollout itself cause an alert storm.
ALTER TABLE users ADD COLUMN IF NOT EXISTS known_login_fingerprints JSONB NOT NULL DEFAULT '[]'::jsonb;

-- The 30-second step of the last authenticator code accepted at sign-in.
-- A code for that step or an earlier one is refused, so each code works
-- once (api/auth/totp/challenge.js).
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;
-- Which authenticator the step above was used with (a short fingerprint of
-- its secret). After someone moves to a new authenticator, the stored step
-- belongs to the old one and must not block the new app's first code.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step_key TEXT;
-- Welcome-email sequence tracker. Keys are 'day1' | 'day3' | 'day7' | 'day14',
-- values are ISO timestamps. Stored as JSONB so we can add new beats later
-- without another migration.
ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_sent JSONB NOT NULL DEFAULT '{}'::jsonb;
-- One-time UI walkthrough flag. NULL = the user hasn't seen / dismissed
-- the in-app tour yet, so AppShell auto-launches it. Re-launchable from
-- the Account page via a Replay button that POSTs { reset: true } and
-- nulls this back out.
ALTER TABLE users ADD COLUMN IF NOT EXISTS walkthrough_completed_at TIMESTAMPTZ;
-- Per-tab tutorial completion. Map of { [tabId]: 'completed' | 'skipped' }
-- so the Topbar info-button can auto-open the walkthrough on a tab's
-- first visit and stay quiet on subsequent visits. Owners can re-open
-- any tab's tutorial via the persistent (i) button regardless of the
-- map state - this only drives auto-trigger.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tutorials_completed JSONB NOT NULL DEFAULT '{}'::jsonb;

-- User classification - independent of subscription state.
--   'regular'    default. Honors normal billing rules.
--   'sponsored'  comp account: full app access without a subscription.
--                Bypasses Paywall via the userContext virtual sub flag.
--   'affiliate'  the human owns an affiliate code in 'affiliates'. Can
--                also be 'regular' + sponsored if needed; user_type just
--                records the primary classification for admin filtering.
ALTER TABLE users ADD COLUMN IF NOT EXISTS user_type TEXT NOT NULL DEFAULT 'regular';
-- Per-user, per-type notification opt-outs. Keys are notification type
-- ids (messages | bookings | documents | payments | support); values
-- are booleans. Missing key → enabled. Set false → muted. Not using a
-- separate column per type so we can add new types later without a
-- schema change.
ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_prefs JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Per-account UI preferences bag (customizable navigation, etc.). Currently
-- holds { hiddenNav: [navId, …] } — tabs the owner has hidden from their own
-- sidebar. Rides the requireUser SELECT so every nav surface can read it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS ui_prefs JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Idempotent constraint via DROP IF EXISTS + ADD. Two plain statements
-- play nicer with our naive migration runner than a DO block would.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_user_type_check;
ALTER TABLE users ADD CONSTRAINT users_user_type_check
  CHECK (user_type IN ('regular', 'sponsored', 'beta', 'affiliate', 'super_admin'));
CREATE INDEX IF NOT EXISTS idx_users_user_type ON users(user_type)
  WHERE user_type <> 'regular';

-- Affiliate program. One row per affiliate user; 'code' is what they
-- share, ?ref=CODE on /signup attributes the conversion. Owner-side the
-- admin can rotate the code without breaking past attributions because
-- they're stored on affiliate_uses by id, not code.
CREATE TABLE IF NOT EXISTS affiliates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  display_name TEXT,
  notes TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliates_user ON affiliates(user_id);

-- Each click-through-and-signup. We stamp the affiliate at signup time
-- (?ref=CODE) so attribution survives later code rotation. 'became_paid_at'
-- + 'monthly_value_cents' populate when the referred user starts paying so
-- the admin can compute revenue-per-affiliate.
CREATE TABLE IF NOT EXISTS affiliate_uses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_id UUID NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
  referred_user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  signed_up_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  became_paid_at TIMESTAMPTZ,
  monthly_value_cents INT
);
CREATE INDEX IF NOT EXISTS idx_affiliate_uses_affiliate
  ON affiliate_uses(affiliate_id, signed_up_at DESC);
CREATE INDEX IF NOT EXISTS idx_affiliate_uses_paid
  ON affiliate_uses(affiliate_id, became_paid_at)
  WHERE became_paid_at IS NOT NULL;

-- ─── Self-serve referral program ("refer one, get one") ──────────────
-- Distinct from the admin-managed affiliates program above. EVERY
-- business owner gets a referral code they set themselves in Settings.
-- When a new user signs up with that code AND becomes a paying owner,
-- BOTH the referrer and the referred user get one free week credited to
-- their Stripe customer balance (next weekly cycle effectively waived).
-- Stacks: N conversions = N free weeks for the referrer.
--
-- referral_codes: one self-set code per owner (user). Code is stored
-- uppercased; uniqueness is global so a link ?ref=CODE resolves to
-- exactly one owner.
CREATE TABLE IF NOT EXISTS referral_codes (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_referral_codes_code ON referral_codes(UPPER(code));

-- referrals: one row per referred signup. converted_at stamps when the
-- referred user first becomes a paying owner. rewarded_at stamps when the
-- REFERRER received their free week (only granted while the referrer is an
-- active paying owner). referred_rewarded_at stamps the REFERRED user's own
-- free week (granted immediately at their first payment, since they are
-- active by definition then). See api/_lib/referrals.js.
CREATE TABLE IF NOT EXISTS referrals (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  referred_user_id      UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  code                  TEXT NOT NULL,
  signed_up_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  converted_at          TIMESTAMPTZ,
  rewarded_at           TIMESTAMPTZ,
  reward_cents          INTEGER,
  referred_rewarded_at  TIMESTAMPTZ,
  referred_reward_cents INTEGER
);
-- Two-sided reward columns added after the initial single-sided release;
-- ALTER so existing databases pick them up.
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS referred_rewarded_at  TIMESTAMPTZ;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS referred_reward_cents INTEGER;
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_user_id, signed_up_at DESC);
-- The sweep that grants pending REFERRER rewards filters by (referrer,
-- converted but not yet rewarded).
CREATE INDEX IF NOT EXISTS idx_referrals_pending
  ON referrals(referrer_user_id)
  WHERE converted_at IS NOT NULL AND rewarded_at IS NULL;
-- The referred-user side: converted but not yet given their own free week.
CREATE INDEX IF NOT EXISTS idx_referrals_referred_pending
  ON referrals(referred_user_id)
  WHERE converted_at IS NOT NULL AND referred_rewarded_at IS NULL;

-- referral_reward_ledger: one row per EARNED free week, per side. The
-- referrals.rewarded_at / referred_rewarded_at stamps mean "earned"; this
-- ledger's applied_at means "delivered". Delivery depends on how the
-- recipient pays:
--   stripe_credit    - a Stripe customer-balance credit (next invoice waived)
--   apple_extension  - an App Store renewal-date extension (+7 days/week).
-- Apple allows two extensions per subscription per 365 days, so Apple
-- weeks can sit here unapplied ("banked") until the window reopens, then
-- go out together in one extension. See api/_lib/referrals.js.
CREATE TABLE IF NOT EXISTS referral_reward_ledger (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  referral_id          UUID NOT NULL REFERENCES referrals(id) ON DELETE CASCADE,
  side                 TEXT NOT NULL CHECK (side IN ('referrer', 'referred')),
  weeks                INTEGER NOT NULL DEFAULT 1,
  method               TEXT CHECK (method IN ('stripe_credit', 'apple_extension')),
  applied_at           TIMESTAMPTZ,
  claimed_at           TIMESTAMPTZ,
  apple_request_id     TEXT,
  apple_effective_date TIMESTAMPTZ,
  note                 TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (referral_id, side)
);
CREATE INDEX IF NOT EXISTS idx_referral_reward_ledger_ws ON referral_reward_ledger(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_referral_reward_ledger_banked
  ON referral_reward_ledger(workspace_id) WHERE applied_at IS NULL;

-- apple_renewal_extensions: every App Store renewal extension we have
-- requested successfully, so the two-per-365-days rule can be checked
-- before calling Apple (who would refuse the third one anyway).
CREATE TABLE IF NOT EXISTS apple_renewal_extensions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id            UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  original_transaction_id TEXT NOT NULL,
  days                    INTEGER NOT NULL,
  request_id              TEXT NOT NULL,
  effective_date          TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_apple_renewal_extensions_txn
  ON apple_renewal_extensions(original_transaction_id, created_at DESC);

-- admin replies inline. Polling-based - realtime can come later. Mirrors
-- the message_threads / messages pattern but a separate table so support
-- traffic doesn't pollute the per-business chat table.
CREATE TABLE IF NOT EXISTS support_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  unread_admin INT NOT NULL DEFAULT 0,
  unread_user  INT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  last_message_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS support_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id UUID NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('user', 'admin')),
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_support_messages_thread
  ON support_messages(thread_id, created_at);

-- Admin audit trail. Every super-admin-initiated mutation appends a row.
-- 'actor_user_id' is the admin who took the action; 'target_user_id' is
-- whoever was affected (nullable for tenant-wide ops). 'meta' stores
-- whatever extra context the call site provides (old/new values, IP, etc.)
-- so we don't have to add columns every time we want to log a new field.
CREATE TABLE IF NOT EXISTS audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_email TEXT,
  target_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- workspace_id + target_kind + target_id extend the table for
-- workspace-scoped audit (refunds, voids, deletions, workflow toggles).
-- target_user_id stays for the super-admin code path. All three new
-- columns are nullable so existing rows + super-admin writes work
-- unchanged.
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS target_kind TEXT;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS target_id   TEXT;
CREATE INDEX IF NOT EXISTS idx_audit_events_workspace
  ON audit_events(workspace_id, created_at DESC) WHERE workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_events_created
  ON audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_target
  ON audit_events(target_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor
  ON audit_events(actor_user_id, created_at DESC);

-- Newsletter signups from the public marketing site. Anonymous
-- (no auth) so we treat the email as the unique key. source tracks
-- where the form was - 'home', 'changelog', etc. - so we can see
-- which pages convert.
CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  source TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unsubscribed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_newsletter_created
  ON newsletter_subscribers(created_at DESC);

-- Owner email campaigns / newsletters. body is owner-authored text; we
-- escape + wrap it in the branded email shell at send time. audience is
-- 'all-clients' | 'tag:<tag>' | 'newsletter' (the owner's website
-- newsletter sign-ups). Marketing-type sends honor each recipient's
-- opt-out + carry a List-Unsubscribe header.
CREATE TABLE IF NOT EXISTS email_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT 'all-clients',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'sent')),
  recipient_count INT NOT NULL DEFAULT 0,
  sent_count INT NOT NULL DEFAULT 0,
  failed_count INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_email_campaigns_workspace
  ON email_campaigns(workspace_id, created_at DESC);

-- Retail products / inventory for the in-person quick-sale (POS) and as
-- invoice line items. track_stock=false = unlimited (e.g. a service-like
-- SKU); when true, stock_qty is decremented atomically on each sale.
CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sku TEXT,
  price NUMERIC(12,2) NOT NULL DEFAULT 0,
  cost NUMERIC(12,2),
  track_stock BOOLEAN NOT NULL DEFAULT TRUE,
  stock_qty INT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  category TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_products_workspace ON products(workspace_id, active);

-- Legal acceptances. Append-only audit trail of every time a user
-- accepted a versioned legal document (terms, privacy, AI disclaimer).
-- IP + user_agent stored for legal evidentiary purposes; never deleted.
-- Plus denormalized columns on users so we can answer "have they
-- accepted the current terms" with one cheap column read instead of
-- a join + sort.
CREATE TABLE IF NOT EXISTS legal_acceptances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document TEXT NOT NULL,
  version TEXT NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_legal_acceptances_user
  ON legal_acceptances(user_id, accepted_at DESC);
CREATE INDEX IF NOT EXISTS idx_legal_acceptances_doc_version
  ON legal_acceptances(document, version);

ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version TEXT;
-- The "we updated our Terms and Privacy Policy" email (api/_lib/legalNotice.js):
-- which pair of versions this person was last emailed about, and when. It is
-- what stops anyone being sent the same notice twice.
ALTER TABLE users ADD COLUMN IF NOT EXISTS legal_notice_version TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS legal_notice_sent_at TIMESTAMPTZ;
-- Backfill: any user already past the whole 14-day window when this column
-- lands gets marked as fully sent so the cron doesn't retroactively spam
-- pre-existing accounts. Self-correcting via the empty-jsonb check.
UPDATE users
SET welcome_sent = jsonb_build_object(
  'day1',  created_at::text,
  'day3',  created_at::text,
  'day7',  created_at::text,
  'day14', created_at::text
)
WHERE welcome_sent = '{}'::jsonb
  AND created_at < NOW() - INTERVAL '14 days';

CREATE TABLE IF NOT EXISTS clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT,
  stage TEXT NOT NULL DEFAULT 'lead' CHECK (stage IN ('lead', 'active', 'paused')),
  tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  notes TEXT,
  lifetime_value NUMERIC(12,2) NOT NULL DEFAULT 0,
  source TEXT,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_clients_workspace_stage ON clients(workspace_id, stage);
-- Public-contact lookup (api/calendar/public/contact.js) and invite-claim
-- (api/_lib/clientPortal.js) both query clients by (workspace_id,
-- lower(email)). Without this, every inbound contact-form submit and
-- every portal signup runs a full clients scan for the workspace.
CREATE INDEX IF NOT EXISTS idx_clients_workspace_email
  ON clients(workspace_id, lower(email))
  WHERE email IS NOT NULL;
-- Cross-workspace email match for the portal claim in api/_lib/clientPortal.js
-- (myClientIds): it links a signed-in user to ALL their clients rows by
-- LOWER(email) with no workspace_id filter, so the composite index above
-- can't serve it. Without this standalone functional index that UPDATE
-- seq-scans the entire clients table on every /api/me for verified users.
CREATE INDEX IF NOT EXISTS idx_clients_email_lower ON clients(LOWER(email)) WHERE email IS NOT NULL;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS referred_by_client_id UUID REFERENCES clients(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_clients_referred_by ON clients(referred_by_client_id);
-- Phone + per-client SMS consent. sms_consent_at NULL means "not opted in"
-- - the reminders cron and any future broadcast paths will skip them.
-- Phone stored normalized to E.164 (+15551234567); pre-normalize before
-- write (see _lib/sms.js).
ALTER TABLE clients ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS sms_consent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_clients_phone ON clients(phone) WHERE phone IS NOT NULL;
-- Client-add invite. When an owner adds a client with an email (or
-- imports them), we email a "claim your account" link once. Stamp
-- prevents resending on rapid edits / re-imports.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS invite_sent_at TIMESTAMPTZ;

-- Web Push subscriptions. One row per (user, browser/device). Each
-- subscription is an endpoint URL + the public ECDH + auth keys the
-- browser issued. We strip rows on 404/410 from the push provider so
-- stale subscriptions clear themselves.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  p256dh_key TEXT NOT NULL,
  auth_key TEXT NOT NULL,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subscriptions_user_endpoint
  ON push_subscriptions(user_id, endpoint);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions(user_id);

-- Native (APNs) device tokens - the iOS-app sibling of web
-- push_subscriptions. token is globally unique: a device that changes
-- hands between accounts re-registers and the upsert moves the row to
-- the new user. Rows die on user deletion (CASCADE) and on Apple
-- telling us the token is gone (410/Unregistered → DELETE in apns fanout).
CREATE TABLE IF NOT EXISTS push_device_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL DEFAULT 'ios' CHECK (platform IN ('ios', 'android')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_push_device_tokens_user
  ON push_device_tokens(user_id);

-- Client portal: when an end-customer signs up to Ivy, we link their user
-- account to every existing 'clients' row that matches their email so they
-- can see their data across multiple businesses they book with. user_id
-- nullable because most rows are created by owners before the client signs up.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_clients_user ON clients(user_id);
-- Saved address for mobile-service bookings. Captured at first booking;
-- the public booker pre-fills it on subsequent visits.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS address TEXT;
-- Saved card on file (Stripe customer + default payment method per
-- workspace). Workspace-scoped because Stripe Connect accounts are
-- per-workspace - a client can have a card saved with biz A but not
-- with biz B. We never store full PANs; only the Stripe handles +
-- display fragments (brand, last 4 digits, exp month/year) so the
-- portal UI can render "Visa ending in 4242" without an extra round
-- trip.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS payment_method_id TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS payment_method_brand TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS payment_method_last4 TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS payment_method_exp_month INT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS payment_method_exp_year INT;
CREATE INDEX IF NOT EXISTS idx_clients_stripe_customer
  ON clients(stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
-- A client record made by a public checkout (package, membership, program,
-- shop) before any money arrived (api/_lib/checkoutClients.js). The stamp
-- is cleared when the checkout is completed. A record still stamped after
-- a few days, with nothing else attached to it, was an abandoned (or junk)
-- checkout and the nightly sweep removes it (api/cron/db-prune.js).
ALTER TABLE clients ADD COLUMN IF NOT EXISTS checkout_pending_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_clients_checkout_pending
  ON clients(workspace_id, checkout_pending_at) WHERE checkout_pending_at IS NOT NULL;

-- Profile fields. Owners can attach a profile photo + a list of files
-- per client (e.g. trainer before/after photos, intake-form scans,
-- consent forms). Files live in Vercel Blob; we store the public URL +
-- mime + filename + uploaded-at in a JSONB array. Capped at 100
-- attachments per client by application logic - no DB constraint.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS photo_url TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
-- Per-client photo gallery - distinct from "attachments" (which carries
-- arbitrary files like signed PDFs and intake-form scans). Each entry
-- shape: { id, url, blobPathname, caption?, takenAt?, uploadedAt }.
-- Personal trainers stash before/after photos here, stylists keep
-- transformation albums, contractors document job-site progress -
-- the surface is the same across verticals.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS gallery_photos JSONB NOT NULL DEFAULT '[]'::jsonb;
-- Per-(client, workspace) email notification preferences. Same JSONB shape
-- as users.notification_prefs but keyed by the email-type ids in
-- EMAIL_NOTIFY_TYPES (api/_lib/notificationPrefs.js). Missing key = enabled.
-- Clients of multiple businesses naturally get one set of prefs per
-- membership (the clients table is workspace-scoped). NULL/false explicitly
-- disables that type for that client; transactional-critical sends
-- (verification, password reset, account deletion) ignore this.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS notification_prefs JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS calendar_settings (
  workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  biz_name TEXT NOT NULL DEFAULT 'My business',
  slug TEXT UNIQUE,
  slot_minutes INT NOT NULL DEFAULT 30,
  -- When TRUE, bookable start times step by each service's OWN length
  -- (back-to-back) instead of the fixed slot_minutes grid.
  slot_fit_service BOOLEAN NOT NULL DEFAULT FALSE,
  buffer_minutes INT NOT NULL DEFAULT 0,
  min_notice_hours INT NOT NULL DEFAULT 4,
  -- How far in advance (days) a client may book on the public page.
  -- 0 = no limit (any future date). Default 180 days.
  max_advance_days INT NOT NULL DEFAULT 180,
  availability JSONB NOT NULL DEFAULT '{"0":[],"1":[{"start":540,"end":1020}],"2":[{"start":540,"end":1020}],"3":[{"start":540,"end":1020}],"4":[{"start":540,"end":1020}],"5":[{"start":540,"end":840}],"6":[]}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_calendar_settings_slug ON calendar_settings(slug);
-- Minimum advance notice (hours) before a client can book on the public
-- page. Past times are always excluded regardless of this value.
--
-- Default 4h (was 24h): same-day fills are core revenue for the ICP
-- (stylists, massage, trainers) and the old default silently refused
-- them until the owner discovered the setting. SET DEFAULT only affects
-- NEW workspaces - existing owners keep whatever they have.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS min_notice_hours INT NOT NULL DEFAULT 4;
ALTER TABLE calendar_settings ALTER COLUMN min_notice_hours SET DEFAULT 4;
-- Default 180d booking horizon (was 60d): doulas book by due date and
-- photographers book seasons ahead - 60d showed their clients "no
-- availability" with no explanation. NEW workspaces only.
ALTER TABLE calendar_settings ALTER COLUMN max_advance_days SET DEFAULT 180;
-- Start-time spacing. slot_minutes is the fixed grid (e.g. 60 = top of the
-- hour). slot_fit_service=TRUE instead steps starts by each service's own
-- length so appointments pack back-to-back.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS slot_fit_service BOOLEAN NOT NULL DEFAULT FALSE;
-- Booking horizon: clients can book at most this many days ahead on the
-- public page (0 = no limit). Past days/times are always excluded.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS max_advance_days INT NOT NULL DEFAULT 180;
-- Discover: opt-in directory listing on /me/discover. A business with
-- discoverable=true and a slug is shown to all signed-in clients. Tagline
-- is the one-line pitch shown under the business name on the listing.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS discoverable BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS tagline TEXT;
-- Lead instant reply: when a prospect submits the owner's website contact
-- form, auto-send them a white-labeled acknowledgement with the booking
-- link, so no inbound lead waits. On by default; message NULL = default copy.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS lead_instant_reply_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS lead_instant_reply_message TEXT;
-- iCal subscription feed. Owner generates a token and pastes the resulting
-- URL into Google Cal / Apple Cal / Outlook to mirror their Ivy bookings
-- into their personal calendar. We store the sha256 of the token so leaked
-- DB rows can't be replayed; the raw token only lives in the URL the owner
-- shares with their own calendar app.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS ical_feed_token_hash TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS ical_feed_token_created_at TIMESTAMPTZ;
-- Google Calendar OAuth: refresh_token encrypted at rest (uses _lib/secrets).
-- google_calendar_id is the dedicated "Ivy Bookings" calendar we create
-- on connect; google_email is for display on the Sync drawer ("connected
-- as kayla@gmail.com"). Disconnecting clears all four.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS google_refresh_token_encrypted TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS google_calendar_id TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS google_email TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS google_connected_at TIMESTAMPTZ;
-- Inbound busy-block sync: when enabled, the cron pulls busy times from
-- the owner's connected Google calendar and stores them as opaque
-- external_busy_blocks. The slot-conflict check on the public booking
-- page consults those blocks so a personal event blocks the Ivy slot
-- automatically.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS google_block_inbound BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS google_inbound_last_sync_at TIMESTAMPTZ;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS google_inbound_last_error TEXT;
-- Discover filters. Owners set these in the website builder so client
-- searches on the /me/discover tab can compose them with service queries.
-- address_label is the human-readable line shown on the card; lat/lng
-- power radius search via haversine. Optional - businesses without
-- coordinates are excluded from distance-bounded queries but still match
-- non-distance filters.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS address_label TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
-- Mobile service area: how far the owner travels from their base
-- location. Used in the public booking page to gate "where do you
-- need us?" inputs and (eventually) drive Discover-by-distance for
-- mobile providers. Nullable - owners who don't run mobile services
-- leave it untouched.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS service_radius_miles INT
  CHECK (service_radius_miles IS NULL OR (service_radius_miles > 0 AND service_radius_miles <= 500));
-- IANA timezone name (e.g. "America/Los_Angeles"). Owner sets it during
-- onboarding so booking confirmations + Discover cards display the right
-- local time. Nullable for legacy rows; consumers fall back to UTC.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS timezone TEXT;
-- Repair timezones Postgres doesn't recognize. Historically the value was
-- validated via Intl only, but crons inline it into AT TIME ZONE SQL where
-- an Intl-valid-but-PG-unknown name throws for the WHOLE batch query - one
-- bad row breaks the cron for every workspace. Reset those rows to UTC.
-- Idempotent: 'UTC' is in pg_timezone_names, so repaired rows never re-match.
UPDATE calendar_settings SET timezone = 'UTC'
  WHERE timezone IS NOT NULL
    AND timezone NOT IN (SELECT name FROM pg_timezone_names);
CREATE INDEX IF NOT EXISTS idx_calendar_settings_latlng
  ON calendar_settings(lat, lng) WHERE lat IS NOT NULL AND lng IS NOT NULL;
-- Service-name search: pg_trgm makes ILIKE '%foo%' index-backed at scale.
-- Falls back gracefully (sequential scan) on Postgres builds without it.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_services_name_trgm
  ON services USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_services_workspace_price
  ON services(workspace_id, price);

-- Reviews. Tied to a specific booking so we can prove the reviewer was
-- actually a client + a UNIQUE (booking_id) prevents review spam. Hidden
-- reviews don't count in the average; owners can reply with one
-- owner_response per review.
CREATE TABLE IF NOT EXISTS reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL,
  reviewer_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewer_name TEXT NOT NULL,
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  text TEXT,
  status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden', 'pending')),
  owner_response TEXT,
  owner_responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Reviews now AUTO-PUBLISH ('visible') immediately. Owners can respond to
-- any review and can APPEAL one for removal; only the support team (super-
-- admin) hides it via an approved appeal. 'pending' stays a valid value
-- only for backward-compat with legacy rows.
ALTER TABLE reviews ALTER COLUMN status SET DEFAULT 'visible';
ALTER TABLE reviews DROP CONSTRAINT IF EXISTS reviews_status_check;
ALTER TABLE reviews ADD CONSTRAINT reviews_status_check
  CHECK (status IN ('visible', 'hidden', 'pending')) NOT VALID;
-- Publish any reviews that were previously held for moderation.
UPDATE reviews SET status = 'visible' WHERE status = 'pending';
-- Appeal flow: owner files an appeal (→ 'requested'); support approves
-- (review hidden) or denies (stays visible).
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS appeal_status TEXT NOT NULL DEFAULT 'none'
  CHECK (appeal_status IN ('none', 'requested', 'approved', 'denied'));
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS appeal_reason TEXT;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS appeal_requested_at TIMESTAMPTZ;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS appeal_resolved_at TIMESTAMPTZ;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS appeal_resolved_by UUID;
CREATE INDEX IF NOT EXISTS idx_reviews_workspace_recent
  ON reviews(workspace_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_unique_per_booking
  ON reviews(booking_id) WHERE booking_id IS NOT NULL;
-- One review per signed-in client per business - prevents a verified
-- client from spamming. Only fires when reviewer_user_id is set, so
-- token-issued reviews (no logged-in user) still pass through cleanly.
CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_unique_per_user
  ON reviews(workspace_id, reviewer_user_id) WHERE reviewer_user_id IS NOT NULL;

-- Mirror of busy times from the owner's connected external calendar
-- (Google for now). Treated as opaque blockers in slot availability
-- - never editable from Ivy. Refreshed by api/cron/google-busy-sync;
-- rows the most-recent sync didn't include are deleted, so cancellations
-- in the upstream calendar free the slot back up automatically.
CREATE TABLE IF NOT EXISTS external_busy_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'google',
  source_event_id TEXT,
  date DATE NOT NULL,
  start_min INT NOT NULL,
  end_min INT NOT NULL,
  summary TEXT,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_external_busy_workspace_date
  ON external_busy_blocks(workspace_id, date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_external_busy_workspace_event
  ON external_busy_blocks(workspace_id, source, source_event_id)
  WHERE source_event_id IS NOT NULL;

-- Packages: owner-defined session bundles (e.g. "10 Cuts for $750"). Two
-- tables - packages is the template, client_packages is the per-client
-- purchase / assignment with a remaining-credits counter that decrements
-- when bookings consume a credit.
--
-- service_ids[] makes packages multi-service (e.g. "10 of any haircut"
-- across two services). Empty array means "valid for any service in
-- the workspace".
CREATE TABLE IF NOT EXISTS packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  service_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  session_count INT NOT NULL CHECK (session_count > 0),
  price NUMERIC(12,2) NOT NULL DEFAULT 0,
  expiry_days INT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_packages_workspace_active
  ON packages(workspace_id, active);

-- Snapshot pattern: name / service_ids / credits_total / price are
-- copied at sale time so owners can edit / delete the template later
-- without breaking outstanding bundles.
CREATE TABLE IF NOT EXISTS client_packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  package_id UUID REFERENCES packages(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  service_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  credits_total INT NOT NULL,
  credits_remaining INT NOT NULL,
  price NUMERIC(12,2) NOT NULL DEFAULT 0,
  invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','exhausted','expired','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (credits_remaining >= 0 AND credits_remaining <= credits_total)
);
CREATE INDEX IF NOT EXISTS idx_client_packages_client
  ON client_packages(client_id, status);
CREATE INDEX IF NOT EXISTS idx_client_packages_workspace
  ON client_packages(workspace_id, status);

-- Bookings link to the client_package they consume (if any) so cancels
-- can refund the credit and the owner / client can see "credit used"
-- on each session.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS client_package_id UUID
  REFERENCES client_packages(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_bookings_client_package
  ON bookings(client_package_id) WHERE client_package_id IS NOT NULL;

-- Waitlist. When a slot is full (solo slot already booked, or group
-- class at capacity), clients can join a per-(service, date, start_min,
-- end_min) queue. On cancellation, the booking-cancel paths promote
-- the oldest waiting entry into a real booking + notify the client.
CREATE TABLE IF NOT EXISTS waitlist_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  client_name TEXT NOT NULL,
  client_email TEXT NOT NULL,
  client_phone TEXT,
  date DATE NOT NULL,
  start_min INT NOT NULL,
  end_min INT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','promoted','cancelled')),
  promoted_booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL,
  promoted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_waitlist_slot
  ON waitlist_entries(workspace_id, service_id, date, start_min, end_min, status);
CREATE INDEX IF NOT EXISTS idx_waitlist_workspace_status
  ON waitlist_entries(workspace_id, status, created_at);
-- Email branding. Owners can upload a logo, pick an accent color
-- for buttons, and set a multi-line signature/footer that goes at
-- the bottom of every client-facing email (invoices, documents,
-- booking reminders, etc.). All optional - fall back to "Ivy"
-- defaults when unset so existing workspaces don't change behavior
-- until the owner customizes.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS brand_logo_url TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS brand_logo_blob_pathname TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS brand_accent_color TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS brand_email_signature TEXT;
-- The business's postal address, printed at the bottom of its marketing
-- emails (US email law requires the sender's postal address on those).
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS biz_mailing_address TEXT;
-- Invoice design (src/lib/invoiceDesign.js): font key, layout key, the
-- footer line printed under every invoice, and the business's own contact
-- lines (address, phone, email) shown in the From block.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS brand_font TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS invoice_layout TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS invoice_footer TEXT;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS biz_contact TEXT;

-- Coarse category for the Discover directory (Wellness / Beauty / Fitness /
-- Health / Professional). Optional - null means "uncategorized" and the biz
-- only matches the All chip.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS category TEXT;
CREATE INDEX IF NOT EXISTS idx_calendar_settings_discoverable ON calendar_settings(discoverable) WHERE discoverable = TRUE;

CREATE TABLE IF NOT EXISTS services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  duration_minutes INT NOT NULL,
  price NUMERIC(12,2) NOT NULL DEFAULT 0,
  display_order INT NOT NULL DEFAULT 0,
  description TEXT,
  photo_url TEXT,
  prep_instructions TEXT,
  reminder_minutes INT[] NOT NULL DEFAULT ARRAY[10080, 2880, 1440, 120]::int[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE services ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE services ADD COLUMN IF NOT EXISTS photo_url TEXT;
ALTER TABLE services ADD COLUMN IF NOT EXISTS prep_instructions TEXT;
-- Group bookings: capacity > 1 means N clients can share the same slot
-- (yoga class, group therapy, fitness session). hasConflict permits
-- same-service+same-slot bookings up to this number; different-service
-- overlaps still conflict.
ALTER TABLE services ADD COLUMN IF NOT EXISTS capacity INT NOT NULL DEFAULT 1
  CHECK (capacity >= 1 AND capacity <= 1000);
ALTER TABLE services ADD COLUMN IF NOT EXISTS reminder_minutes INT[] NOT NULL DEFAULT ARRAY[10080, 2880, 1440, 120]::int[];
CREATE INDEX IF NOT EXISTS idx_services_workspace ON services(workspace_id, display_order);
-- Deposit policy. type='percent' → amount is 0–100 % of price.
-- type='fixed' → amount is USD. type='none' → pay-on-completion (default).
ALTER TABLE services ADD COLUMN IF NOT EXISTS deposit_type TEXT NOT NULL DEFAULT 'none'
  CHECK (deposit_type IN ('none', 'percent', 'fixed', 'full'));
ALTER TABLE services ADD COLUMN IF NOT EXISTS deposit_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
-- 'full' was added later. The CHECK in the ADD COLUMN above is only
-- applied on first creation - for existing databases the inline check
-- still has the old (none/percent/fixed) values. We drop ANY existing
-- check constraint that references deposit_type by introspecting
-- pg_constraint, then add a fresh one. This is name-agnostic so it
-- survives whatever Postgres auto-named the original constraint.
DO $deposit_type_check$ BEGIN IF EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = 'services' AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%deposit_type%' AND pg_get_constraintdef(c.oid) NOT LIKE '%full%') THEN EXECUTE (SELECT 'ALTER TABLE services DROP CONSTRAINT ' || quote_ident(conname) FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = 'services' AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%deposit_type%' LIMIT 1); ALTER TABLE services ADD CONSTRAINT services_deposit_type_check_v2 CHECK (deposit_type IN ('none', 'percent', 'fixed', 'full')); END IF; END $deposit_type_check$;

-- Mobile / on-location services. location_type tells the booking flow
-- whether the service happens at the owner's place ('in_person'), at the
-- client's address ('mobile'), or over video ('virtual'). For mobile,
-- bookings carry a location_address; the service can also reserve
-- travel time around itself so the next booking on the same day isn't
-- stacked back-to-back across town.
ALTER TABLE services ADD COLUMN IF NOT EXISTS location_type TEXT NOT NULL DEFAULT 'in_person'
  CHECK (location_type IN ('in_person', 'mobile', 'virtual'));
ALTER TABLE services ADD COLUMN IF NOT EXISTS travel_buffer_minutes INT NOT NULL DEFAULT 0
  CHECK (travel_buffer_minutes >= 0 AND travel_buffer_minutes <= 240);
-- Per-service venue. For in_person services, a free-form address /
-- room / suite string shown on booking confirmations and the public
-- page so clients know exactly where to come. For virtual services, a
-- default meeting URL the owner uses (overrides the auto-Jitsi room
-- when set). Empty for mobile (the address comes from the client at
-- booking time and lives on the booking row itself).
ALTER TABLE services ADD COLUMN IF NOT EXISTS location_label TEXT;

-- Visibility model. 'public' = listed on Discover + the public booking
-- page; 'private' = bookable by direct link/ID but not in any list;
-- 'only_me' = completely hidden from clients (effectively a draft).
-- Same three states power services, packages, and websites so the
-- owner UI can render one selector everywhere.
ALTER TABLE services ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public'
  CHECK (visibility IN ('public', 'private', 'only_me'));
ALTER TABLE packages ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public'
  CHECK (visibility IN ('public', 'private', 'only_me'));
ALTER TABLE websites ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public'
  CHECK (visibility IN ('public', 'private', 'only_me'));

-- Cancellation + no-show fee policy. When fee_amount > 0 AND a card is
-- on file for the client, late-cancel/no-show actions auto-charge the
-- fee against the saved card. cancellation_window_hours is the
-- "free-cancel" buffer - anything inside that window is "late."
ALTER TABLE services ADD COLUMN IF NOT EXISTS cancellation_fee_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE services ADD COLUMN IF NOT EXISTS cancellation_window_hours INT NOT NULL DEFAULT 24
  CHECK (cancellation_window_hours >= 0 AND cancellation_window_hours <= 720);
ALTER TABLE services ADD COLUMN IF NOT EXISTS no_show_fee_amount NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Auto review requests: the daily cron mints a one-time token a few
-- days after a completed booking, hashes it onto the row, and emails
-- the client a "rate your experience" link. Once they submit (or the
-- cron caps out at the retry limit), the hash gets nulled so the
-- token can't be reused.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS review_request_token_hash TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS review_requested_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_bookings_review_request_token
  ON bookings(review_request_token_hash) WHERE review_request_token_hash IS NOT NULL;

-- Per-booking deposit tracking. deposit_required is the snapshot of
-- what's owed at booking time (price * percent or fixed); deposit_paid
-- is what's actually been collected. payment_intent enables Stripe
-- refunds when a booking is cancelled.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_required NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_paid NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_paid_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_payment_intent TEXT;

CREATE TABLE IF NOT EXISTS calendar_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  start_min INT NOT NULL,
  end_min INT NOT NULL,
  label TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blocks_workspace_date ON calendar_blocks(workspace_id, date);

-- Owners can use the calendar for personal events too - not just
-- "I'm unavailable" blocks but also things like "Vet appointment 3pm"
-- that they want to see on their own calendar without forcing clients
-- around them. blocks_bookings = TRUE keeps the legacy hard-block
-- behavior; FALSE means "show me this event but don't actually
-- conflict with bookings."
--
-- color: hex code the owner picked from the calendar drawer. Default
-- empty → use the muted "block" gray we ship today. Per-event color
-- coding is the cheapest UX upgrade for owners who manage 20+
-- events a week.
--
-- notes: owner-only private context (never exposed publicly). The
-- existing label column is also owner-only; on the public slot picker
-- everything is redacted to "Busy" regardless of what's stored.
ALTER TABLE calendar_blocks ADD COLUMN IF NOT EXISTS blocks_bookings BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE calendar_blocks ADD COLUMN IF NOT EXISTS color TEXT;
ALTER TABLE calendar_blocks ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE calendar_blocks ADD COLUMN IF NOT EXISTS all_day BOOLEAN NOT NULL DEFAULT FALSE;

-- Per-service color so the owner can visually distinguish a yoga
-- class from a massage at a glance. Default null → falls back to
-- the workspace's accent in the renderer.
ALTER TABLE services ADD COLUMN IF NOT EXISTS color TEXT;


CREATE TABLE IF NOT EXISTS bookings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  service_id UUID REFERENCES services(id) ON DELETE SET NULL,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  client_name TEXT NOT NULL,
  client_email TEXT NOT NULL,
  date DATE NOT NULL,
  start_min INT NOT NULL,
  end_min INT NOT NULL,
  notes TEXT,
  cancelled_at TIMESTAMPTZ,
  recurrence_rule TEXT,
  recurrence_until DATE,
  cancelled_occurrences DATE[] NOT NULL DEFAULT '{}'::date[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS recurrence_rule TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS recurrence_until DATE;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled_occurrences DATE[] NOT NULL DEFAULT '{}'::date[];
-- Per-booking reminder-fire tracker. Keys are the reminder_minutes value as
-- a string (e.g. '120' for the 2-hour reminder); values are ISO timestamps.
-- The cron checks reminders_sent ? key so each beat fires exactly once.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminders_sent JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Google Calendar event id, set when we successfully push a booking into
-- the workspace's connected Google Cal. Lets us PUT/DELETE later.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS google_event_id TEXT;
-- SMS reminder tracking - parallel to reminders_sent (which is email).
-- Same key shape: { '120': '<iso>', '1440': '<iso>', ... }. Decoupled
-- so a Twilio failure doesn't re-fire the email on the next cron tick.
-- client_phone snapshots clients.phone at booking time, so reminders
-- still go out even if the client later updates / deletes the row.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS client_phone TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS sms_sent JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Mobile / on-location address for this booking. NULL for in-person
-- (at the owner's location) and virtual bookings. Captured at the
-- booking step for mobile services (services.location_type = 'mobile').
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS location_address TEXT;
-- Cancellation / no-show fee tracking. fee_charged_amount is what we
-- actually charged (may differ from the service's policy if the owner
-- waived it manually); fee_payment_intent links to the Stripe charge
-- so refunds are possible. fee_charged_kind: 'late_cancel' | 'no_show'.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_charged_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_charged_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_charged_kind TEXT
  CHECK (fee_charged_kind IS NULL OR fee_charged_kind IN ('late_cancel', 'no_show'));
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_payment_intent TEXT;
-- No-show flag: marked by the owner when the client doesn't show up.
-- Distinct from cancellation - the slot is consumed but no service
-- happened. Surfaced in reports + can trigger a no-show fee charge.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS no_show_at TIMESTAMPTZ;
-- Tip captured after the session (post-service email link or owner UI).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tip_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tip_charged_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tip_payment_intent TEXT;
-- Mutation timestamp. Initial CREATE TABLE bookings predates this so it
-- only ships via ALTER. Backfill with NOW() so existing rows aren't NULL.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Virtual / online services. Auto-generated meeting URL minted on
-- insert when the underlying service.location_type = 'virtual'.
-- One unique room per booking so links can't be reused after the
-- session ends. Currently we mint a Jitsi Meet room
-- (https://meet.jit.si/ivy-<token>) - zero-config, no API key
-- needed, works in every modern browser. Owners can override per
-- booking by setting their own URL (e.g. their Zoom personal room).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS video_room_url TEXT;

-- Service add-ons + per-service custom intake fields.
--
-- custom_fields shape: [{ id, label, type, required, options[] }]
--   • text / textarea / number / select / checkbox
--   • options[] only used when type='select'
-- Surfaced at the booking-details step on the public page so we capture
-- service-specific context up front (auto: vehicle make/model, pet
-- breed/size, tutor: subject/grade, etc.) instead of stuffing
-- everything into freeform notes.
--
-- add_ons shape: [{ id, name, price, durationMinutes }]
-- Optional extras the client picks at booking ("hot stones +$20",
-- "deep conditioning +$15"). Extends the slot duration by the sum
-- of selected add-ons' durationMinutes - slot grid recomputes from
-- (service.duration + selected add-ons).
ALTER TABLE services ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE services ADD COLUMN IF NOT EXISTS add_ons JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS custom_field_values JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS add_on_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
-- Snapshot of total at booking time - service.price + sum(add-on prices)
-- minus any gift-card credit applied. Lets reports + invoices reflect
-- what was actually agreed without re-deriving from possibly-edited
-- service prices later.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_total NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Per-occurrence service completion log. Owner marks a booking complete
-- after the session and stashes a freeform note + photos/files. The
-- entry is visible to the specific client in their portal by default
-- (per-record toggle via visibleToClient inside each entry).
--
-- Keyed by ISO date (YYYY-MM-DD) of the occurrence. For non-recurring
-- bookings there's one entry under the booking's date column. For
-- recurring series, each occurrence the owner marks complete adds its
-- own entry. Mirrors the existing cancelled_occurrences DATE[] pattern
-- that already handles per-occurrence cancellations on the same row.
--
-- Shape per entry:
--   {
--     completedAt:        ISO timestamp,
--     completedByUserId:  UUID,           // who clicked (users.id)
--     completedByStaffId: UUID | null,    // for display attribution
--     notes:              string ≤ 8000,
--     attachments:        [{ url, blobPathname, mimeType, filename, uploadedAt }],
--     visibleToClient:    boolean
--   }
--
-- NOTE: completion_notes may contain PHI for healthcare verticals;
-- treat as sensitive in any future export / log redaction pass.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS completion_log JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_bookings_workspace_date ON bookings(workspace_id, date);
-- Service-history view ("show me every completion for this client")
-- runs against this partial GIN index; non-completed bookings are
-- excluded so the index stays tight.
CREATE INDEX IF NOT EXISTS idx_bookings_completion_log
  ON bookings USING gin (completion_log)
  WHERE completion_log <> '{}'::jsonb;

-- Messaging: one thread per (workspace, client). Mode controls whether the
-- client can reply (two-way) or only receive announcements (one-way / broadcast).
CREATE TABLE IF NOT EXISTS message_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'two-way' CHECK (mode IN ('two-way', 'one-way')),
  unread_biz INT NOT NULL DEFAULT 0,
  unread_client INT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  last_message_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_threads_workspace_recent ON message_threads(workspace_id, last_message_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id UUID NOT NULL REFERENCES message_threads(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('biz', 'client', 'system')),
  text TEXT,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  kind TEXT,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);

-- Documents: e-sign workflow. PDF upload + drag-drop field placement land in
-- later phases; the schema accommodates them now via kind/file_url/page_count.
CREATE TABLE IF NOT EXISTS documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'written' CHECK (kind IN ('pdf', 'written')),
  content_html TEXT,
  file_url TEXT,
  page_count INT NOT NULL DEFAULT 1,
  fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  recipient_client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  recipient_name TEXT,
  recipient_email TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'completed', 'voided')),
  sign_token_hash TEXT UNIQUE,
  sent_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  activity JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_documents_workspace ON documents(workspace_id, status);
-- Multi-signer: one row per signer per document. The legacy single-signer
-- shape on documents.recipient_* + sign_token_hash stays in place for
-- backward compatibility - new sends populate document_signers and use
-- per-signer tokens. Sequential ordering is encoded by order_index;
-- only the next-in-line signer has a usable sign_token_hash at any time.
CREATE TABLE IF NOT EXISTS document_signers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  order_index INT NOT NULL DEFAULT 0,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  sign_token_hash TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'awaiting', 'viewed', 'completed', 'declined')),
  field_values JSONB NOT NULL DEFAULT '[]'::jsonb,
  signed_at TIMESTAMPTZ,
  declined_at TIMESTAMPTZ,
  decline_reason TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_document_signers_doc
  ON document_signers(document_id, order_index);
CREATE INDEX IF NOT EXISTS idx_document_signers_client
  ON document_signers(client_id) WHERE client_id IS NOT NULL;
-- The business owner can be a signer too (countersigning an agreement).
-- Their row has no client; is_owner marks it so the editor can offer a
-- "Sign now" button and the portal never treats it as a client's row.
ALTER TABLE document_signers ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE;

-- Tamper-evidence: SHA-256 of (document body + ordered signer field
-- values + signed_at timestamps) computed at completion time. Makes a
-- subsequent edit to the document or its values detectable post-fact.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS completion_hash TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS declined_at TIMESTAMPTZ;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS decline_reason TEXT;
-- PDF support. file_url stores the Vercel Blob URL for the source PDF
-- the owner uploaded; pdf_blob_pathname is the matching pathname so we
-- can clean it up on delete. final_pdf_url is the flattened, stamped
-- PDF generated when all signers complete (signature image + text +
-- date drawn into each field's coordinates), uploaded to Blob too.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS pdf_blob_pathname TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS final_pdf_url TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS final_pdf_blob_pathname TEXT;
-- Status enum needs 'declined' for the multi-signer-decline path.
ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_status_check;
ALTER TABLE documents ADD CONSTRAINT documents_status_check
  CHECK (status IN ('draft', 'sent', 'completed', 'voided', 'declined'));
-- Documents double as templates: when is_template=TRUE the row is a
-- reusable form template (no recipient, status='draft'). Booking the
-- right service auto-clones it into a new instance addressed to the
-- client. instance.template_id points back to the template so we can
-- show "5 sent in last 30d" stats per template.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS is_template BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS template_id UUID REFERENCES documents(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_documents_templates
  ON documents(workspace_id) WHERE is_template = TRUE;
-- Stamps the last time the doc-reminders cron pinged the owner about this
-- still-unsigned document. Used to throttle the nag - once a week max.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS last_overdue_reminder_at TIMESTAMPTZ;
-- Per-service intake-form attachment. UUID[] of document template ids
-- to clone + send when a booking against this service is created.
ALTER TABLE services ADD COLUMN IF NOT EXISTS intake_form_template_ids UUID[] NOT NULL DEFAULT '{}'::uuid[];

-- Per-workspace finance settings (next invoice number, default tax, currency).
CREATE TABLE IF NOT EXISTS finance_settings (
  workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  next_invoice_number INT NOT NULL DEFAULT 1001,
  default_tax_rate NUMERIC(6,3) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD'
);
-- Stripe credentials, encrypted at rest. Owners paste their own restricted
-- API key + webhook signing secret; we never see the plaintext after write.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_publishable_key TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_secret_encrypted TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_webhook_secret_encrypted TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_account_label TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_connected_at TIMESTAMPTZ;

-- ─── Stripe Tax integration ──────────────────────────────────────────
-- Per-workspace toggle for automatic_tax. When TRUE, Stripe computes
-- VAT / sales tax at checkout from the buyer's address against the
-- connected account's tax-registration matrix (configured by the
-- owner via Stripe Dashboard → Tax). Avoids the workspace having to
-- compute jurisdictional tax themselves - Stripe Tax handles every
-- US state, EU member, UK, Canada GST/HST/PST, etc.
--
-- Off by default - owners must explicitly enable + register tax
-- jurisdictions in Stripe Dashboard before turning this on.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_tax_enabled BOOLEAN NOT NULL DEFAULT FALSE;
-- Optional tax behavior override: 'exclusive' (item amounts are pre-
-- tax, Stripe adds tax on top - typical US) or 'inclusive' (item
-- amounts ARE the tax-inclusive total - typical EU). Stripe defaults
-- to exclusive when unset.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_tax_behavior TEXT;
ALTER TABLE finance_settings DROP CONSTRAINT IF EXISTS finance_settings_tax_behavior_check;
ALTER TABLE finance_settings ADD CONSTRAINT finance_settings_tax_behavior_check
  CHECK (stripe_tax_behavior IS NULL OR stripe_tax_behavior IN ('inclusive', 'exclusive'));
-- Stripe Connect (OAuth) support. acct_xxx id from the connect/oauth/token
-- exchange. When set, charges + customers are scoped to this connected
-- account via Stripe-Account header - no need to store their secret key.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_connect_user_id TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_connect_livemode BOOLEAN;
-- Onboarding status for the Account Links (Express) flow:
--   • pending  → Express acct created, owner hasn't finished Stripe-hosted onboarding yet
--   • complete → onboarding finished, charges_enabled=true, ready to receive payments
-- NULL for legacy Standard OAuth rows (those are 'complete' by definition since
-- the OAuth grant is what created the row in the first place).
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_onboarding_status TEXT
  CHECK (stripe_onboarding_status IS NULL OR stripe_onboarding_status IN ('pending', 'complete'));

-- Multi-processor support. Each workspace picks one provider that
-- handles every owner→client charge. 'stripe' is the default for back-
-- compat with everything that's been live.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT 'stripe'
  CHECK (payment_provider IN ('stripe', 'square', 'paypal'));

-- Square Connect (OAuth). Owners click Connect → Square → return with
-- the access_token + refresh_token + merchant_id we encrypt and stash.
-- Tokens rotate; the refresh_token outlasts the access token. We use
-- the merchant's first location as the default for checkouts unless
-- they pick another in settings.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS square_credentials_encrypted TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS square_merchant_id TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS square_location_id TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS square_account_label TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS square_connected_at TIMESTAMPTZ;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS square_environment TEXT;

-- PayPal Commerce Platform (Partner Referrals). Owners click Connect →
-- PayPal → return with their merchant_id; we don't store an OAuth token
-- because PayPal asks the platform to mint short-lived tokens with its
-- own client_id+secret + the merchant's id (auth-assertion pattern).
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS paypal_merchant_id TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS paypal_account_label TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS paypal_connected_at TIMESTAMPTZ;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS paypal_payments_enabled BOOLEAN;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS paypal_environment TEXT;

-- Ways to get paid that no processor handles at checkout (Zelle, Venmo,
-- Cash App, cash, check). The owner lists how to reach them; the public
-- invoice page shows the enabled ones and lets the client say "I've sent
-- it". Nothing moves money through Ivy. Array of
--   { type: 'zelle'|'venmo'|'cashapp'|'cash'|'check'|'other',
--     handle: string, note: string, enabled: bool }
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS manual_methods JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Invoices. Line items live in JSONB to keep editing transactional and simple
-- (each item: { id, description, quantity, rate }).
CREATE TABLE IF NOT EXISTS invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  client_name TEXT,
  client_email TEXT,
  issue_date DATE NOT NULL DEFAULT CURRENT_DATE,
  due_date DATE,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  tax_rate NUMERIC(6,3) NOT NULL DEFAULT 0,
  discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'paid', 'overdue', 'voided')),
  view_token_hash TEXT UNIQUE,
  sent_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  paid_method TEXT,
  activity JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, number)
);
CREATE INDEX IF NOT EXISTS idx_invoices_workspace_status ON invoices(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_invoices_workspace_issued ON invoices(workspace_id, issue_date DESC);
-- Reminder dedupe stamps. last_overdue_reminder_at repeats weekly (set by
-- the invoice-overdue cron); due_soon_reminder_sent_at fires ONCE, a few
-- days before due_date (the invoice-due-soon cron).
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS last_overdue_reminder_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS due_soon_reminder_sent_at TIMESTAMPTZ;

-- Expenses. Owners log deductible business spend with category +
-- optional vendor + notes + receipt URL. Categories map to IRS
-- Schedule C lines so the annual tax export aggregates correctly.
CREATE TABLE IF NOT EXISTS expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  amount NUMERIC(12,2) NOT NULL,
  date DATE NOT NULL,
  category TEXT NOT NULL,
  vendor TEXT,
  notes TEXT,
  receipt_url TEXT,
  payment_method TEXT,
  is_deductible BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_expenses_workspace_date ON expenses(workspace_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_workspace_category ON expenses(workspace_id, category, date DESC);
-- Tracks the most recent Stripe checkout session per invoice. Webhook lookup
-- uses this to find the invoice when checkout.session.completed fires.
-- Snapshot of what was actually paid, captured at payment time.
-- Distinct from computeTotals(items, tax, discount) which would re-derive
-- against possibly-edited items later. The Stripe / manual / Square /
-- PayPal "mark paid" paths all write this; reports + receipts read it.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12,2);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS stripe_session_id TEXT;
CREATE INDEX IF NOT EXISTS idx_invoices_stripe_session ON invoices(stripe_session_id) WHERE stripe_session_id IS NOT NULL;
-- Refunds. payment_intent gets captured on checkout.session.completed
-- so the refund endpoint can target it. refunded_amount tracks partial
-- refunds - when it equals the total, status flips to 'refunded'.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS stripe_payment_intent TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
-- "Client says they paid" - set by the public invoice page when the
-- client taps "I've sent it" for a manual method (Zelle, Venmo, ...).
-- The owner confirms (mark-paid) or clears it (clear-claim). The
-- notified_at stamp throttles owner notifications to one per 24h per
-- invoice however many times the client taps.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_claimed_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_claimed_method TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_claimed_note TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_claim_notified_at TIMESTAMPTZ;
-- Delayed-settlement payments (ACH Direct Debit etc). Stripe reports the
-- Checkout session complete while payment_status is still 'unpaid'; the
-- debit settles (or fails) up to 4 business days later via the
-- checkout.session.async_payment_* events. While waiting, the invoice stays
-- 'sent'/'overdue' and carries this stamp so the owner sees "Payment
-- processing" instead of chasing the client. Cleared on paid or failed.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_processing_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_processing_method TEXT;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('draft', 'sent', 'paid', 'overdue', 'voided', 'refunded'));

-- Time tracking. One row per timer entry; the running entry has
-- ended_at = NULL. duration_seconds is computed at stop, or live in
-- the UI from started_at. Once an entry is rolled into an invoice
-- (via /api/time-entries/bill), invoice_id is set and status flips
-- to 'billed' so it doesn't get billed again. Hourly rate is a
-- snapshot at start so changing the default later doesn't rewrite
-- the time you've already tracked.
CREATE TABLE IF NOT EXISTS time_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  service_id UUID REFERENCES services(id) ON DELETE SET NULL,
  description TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  duration_seconds INT,
  hourly_rate NUMERIC(12,2) NOT NULL DEFAULT 0,
  billable BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','stopped','billed')),
  invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_time_entries_workspace
  ON time_entries(workspace_id, status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_time_entries_client
  ON time_entries(client_id, status) WHERE client_id IS NOT NULL;
-- One workspace can only have ONE running entry at a time. Enforced
-- with a partial unique index - keeps the timer UI simple (single
-- start/stop button) without race-condition surprises.
CREATE UNIQUE INDEX IF NOT EXISTS idx_time_entries_one_running
  ON time_entries(workspace_id) WHERE status = 'running';
-- Per-workspace default hourly rate. Stored on finance_settings so
-- new entries can default to it without an extra round trip.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS default_hourly_rate NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Quotes / estimates. Mirrors invoices for the structural pieces
-- (line items, tax, discount, notes, public view token) but lives
-- in its own table because the LIFECYCLE is different: a quote is
-- proposed, the client accepts or declines, and on accept it
-- becomes an invoice. We never mutate a quote post-acceptance -
-- the resulting invoice carries the snapshot.
CREATE TABLE IF NOT EXISTS quotes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  client_name TEXT,
  client_email TEXT,
  issue_date DATE NOT NULL DEFAULT CURRENT_DATE,
  expiry_date DATE,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  tax_rate NUMERIC(6,3) NOT NULL DEFAULT 0,
  discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'accepted', 'declined', 'expired', 'voided')),
  view_token_hash TEXT UNIQUE,
  sent_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  declined_at TIMESTAMPTZ,
  decline_reason TEXT,
  -- When accepted, we create an invoice and link it here so the
  -- owner sees "this quote turned into INV-1042" in the activity log.
  resulting_invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
  activity JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, number)
);
CREATE INDEX IF NOT EXISTS idx_quotes_workspace_status
  ON quotes(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_quotes_workspace_issued
  ON quotes(workspace_id, issue_date DESC);

-- Auto-incrementing quote number (parallels finance_settings.next_invoice_number).
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS next_quote_number INT NOT NULL DEFAULT 1001;

-- Gift cards. Each row is one issued card with a redeemable code.
-- balance_cents drains as the card is applied to bookings/invoices;
-- we never destructively edit history, so the audit trail comes
-- from gift_card_redemptions.
CREATE TABLE IF NOT EXISTS gift_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  -- Public code shown to recipients. 12+ chars, ambiguity-free
  -- (no 0/O/1/I), uppercase. Hashed for lookup so a leaked DB
  -- doesn't immediately give attackers usable codes.
  code_hash TEXT NOT NULL UNIQUE,
  -- Last 4 chars of the raw code for the owner dashboard so they
  -- can identify a row without seeing the full code (which we
  -- can't decrypt). Recipients see the full code via email.
  code_last4 TEXT NOT NULL,
  original_amount_cents INT NOT NULL CHECK (original_amount_cents > 0),
  balance_cents INT NOT NULL CHECK (balance_cents >= 0),
  -- Stripe payment_intent for the purchase, so refunds are possible.
  stripe_payment_intent TEXT,
  sender_name TEXT,
  sender_email TEXT,
  recipient_name TEXT,
  recipient_email TEXT,
  message TEXT,
  -- Optional expiry. Many states cap minimum expiry windows for
  -- gift cards - owners set this per workspace policy. NULL = no
  -- expiry (default).
  expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'depleted', 'expired', 'voided')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_gift_cards_workspace
  ON gift_cards(workspace_id, status, created_at DESC);

-- Append-only audit of every redemption (or partial spend) of a
-- gift card. amount_cents is what came off this card in this
-- transaction. applied_to_kind names the target object so reports
-- can join back ('booking' | 'invoice'); applied_to_id is the
-- target's UUID.
CREATE TABLE IF NOT EXISTS gift_card_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gift_card_id UUID NOT NULL REFERENCES gift_cards(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  amount_cents INT NOT NULL CHECK (amount_cents > 0),
  applied_to_kind TEXT NOT NULL CHECK (applied_to_kind IN ('booking', 'invoice')),
  applied_to_id UUID,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_gc_redemptions_card
  ON gift_card_redemptions(gift_card_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gc_redemptions_workspace
  ON gift_card_redemptions(workspace_id, created_at DESC);

-- Bookings + invoices both surface their gift-card credit in their
-- own row so reports + receipts include it without a join.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS gift_card_credit_cents INT NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gift_card_credit_cents INT NOT NULL DEFAULT 0;

-- Per-booking link to the invoice generated by the "Collect in person"
-- flow. Letting re-clicks reuse the same draft instead of stacking up
-- duplicate invoices in Finance.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS collect_invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL;

-- Phone-only / walk-in clients: a booking no longer requires an email
-- address (confirmation email simply doesn't send). Idempotent - DROP
-- NOT NULL on an already-nullable column is a no-op.
ALTER TABLE bookings ALTER COLUMN client_email DROP NOT NULL;

-- Client-side "hide this business from my portal". Set by the client
-- (POST /api/me/businesses/hide); the business's OWN client record is
-- untouched - this only stops the connection from surfacing in the
-- client's portal (myClientIds filters on it). NULL = visible.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS portal_hidden_at TIMESTAMPTZ;
-- Who a person's profile goes to. A client record is tied to a person's
-- account by email (api/_lib/clientPortal.js), which a business can cause
-- on its own by typing someone's address. So being tied is not consent:
--   user_linked_at     when the record was tied to the account it has now
--   profile_shared_at  when that person chose to share their profile
--                      (phone, address, birthday, emergency contact, photo)
--                      with this business. NULL = the profile is neither
--                      written to this record nor read from it
--                      (api/me/profile.js).
ALTER TABLE clients ADD COLUMN IF NOT EXISTS user_linked_at TIMESTAMPTZ;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS profile_shared_at TIMESTAMPTZ;
-- The person's own copy of that profile, as they last saved it (keys are
-- the clients column names). It is what their profile form shows and what
-- a business receives when they start sharing, so it does not depend on
-- which businesses they share with, and no business can change it. NULL
-- until their first save after this was added; until then the form reads
-- from a record they share with, as it always did.
ALTER TABLE users ADD COLUMN IF NOT EXISTS portal_profile JSONB;
-- Kept by the database so no code path can forget: a record tied to an
-- account gets its link time, and one that moves to a different account
-- (or loses it) drops the previous person's choice to share.
CREATE OR REPLACE FUNCTION clients_link_tracking() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.user_id IS NOT NULL AND NEW.user_linked_at IS NULL THEN
      NEW.user_linked_at := NOW();
    END IF;
  ELSIF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    NEW.user_linked_at := CASE WHEN NEW.user_id IS NULL THEN NULL ELSE NOW() END;
    IF NEW.profile_shared_at IS NOT DISTINCT FROM OLD.profile_shared_at THEN
      NEW.profile_shared_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS clients_link_tracking_trg ON clients;
CREATE TRIGGER clients_link_tracking_trg
  BEFORE INSERT OR UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION clients_link_tracking();
-- Records tied to an account before these columns existed keep working as
-- they did: marked shared, once. Every record tied afterwards has a link
-- time (the trigger above), so re-running this never touches a new one.
UPDATE clients SET profile_shared_at = NOW(), user_linked_at = NOW()
 WHERE user_id IS NOT NULL AND user_linked_at IS NULL;

-- Memberships: self-serve recurring subscriptions. Owners define
-- one or more "membership" tiers (name, price, perks). Each tier
-- gets a Stripe Product + Price provisioned on the connected
-- account at first save; the public booking page surfaces a
-- "Join the membership" card that opens a Stripe Checkout in
-- subscription mode. Webhook lifecycle (customer.subscription.*)
-- mirrors state into client_memberships.
CREATE TABLE IF NOT EXISTS memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  -- Pricing snapshot. Stored on the row so the displayed price
  -- always matches the Stripe Price (they're created together).
  -- Currency comes from finance_settings.currency.
  price_cents INT NOT NULL CHECK (price_cents >= 0),
  interval TEXT NOT NULL DEFAULT 'month'
    CHECK (interval IN ('week', 'month', 'quarter', 'year')),
  -- Stripe handles. Created on the first save against the connected
  -- account; reused on subsequent membership-checkout calls. NULL
  -- when the workspace hasn't connected Stripe yet - UI gates the
  -- public sign-up flow accordingly.
  stripe_product_id TEXT,
  stripe_price_id TEXT,
  -- Free-form JSONB list of perks (["Unlimited bookings", "10% off products"]).
  perks JSONB NOT NULL DEFAULT '[]'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  display_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_memberships_workspace
  ON memberships(workspace_id, active, display_order);

-- Per-client membership state. One row per (workspace, client,
-- membership) - a client can have multiple historical subscriptions
-- to the same tier (cancelled, re-joined). We DON'T enforce uniqueness
-- on (client, membership) so the audit trail of past tiers is preserved.
CREATE TABLE IF NOT EXISTS client_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  membership_id UUID REFERENCES memberships(id) ON DELETE SET NULL,
  -- Snapshot at sign-up time so the row stays meaningful even if the
  -- owner edits / deletes the underlying tier.
  membership_name TEXT NOT NULL,
  price_cents INT NOT NULL,
  interval TEXT NOT NULL,
  stripe_subscription_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'past_due', 'cancelled', 'incomplete')),
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_client_memberships_workspace
  ON client_memberships(workspace_id, status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_memberships_client
  ON client_memberships(client_id, status);

-- PayPal subscription support (parallel to memberships.stripe_price_id /
-- client_memberships.stripe_subscription_id). A tier can be provisioned on
-- either processor; the provider column records which one a given client
-- membership runs on so renewals/cancels route to the right adapter.
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS paypal_plan_id TEXT;
ALTER TABLE client_memberships ADD COLUMN IF NOT EXISTS paypal_subscription_id TEXT;
ALTER TABLE client_memberships ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'stripe';
CREATE UNIQUE INDEX IF NOT EXISTS idx_client_memberships_paypal_sub
  ON client_memberships(paypal_subscription_id) WHERE paypal_subscription_id IS NOT NULL;

-- A plan change the BUSINESS asked for that would cost the member more (a
-- higher price, or a different billing period). It is not applied: it waits
-- here until the member agrees from the link emailed to them
-- (api/_lib/membershipChange.js). Only the hash of that link is kept.
ALTER TABLE client_memberships ADD COLUMN IF NOT EXISTS pending_membership_id UUID REFERENCES memberships(id) ON DELETE SET NULL;
ALTER TABLE client_memberships ADD COLUMN IF NOT EXISTS pending_change_token_hash TEXT;
ALTER TABLE client_memberships ADD COLUMN IF NOT EXISTS pending_change_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_client_memberships_pending_change
  ON client_memberships(pending_change_token_hash) WHERE pending_change_token_hash IS NOT NULL;

-- Membership payments as revenue (api/_lib/membershipRevenue.js). Every
-- revenue figure reads paid invoices, and a membership payment never made
-- one, so membership money was missing from all of them. Each payment the
-- payment provider takes for a membership is now recorded as a paid
-- invoice: source 'membership', source_id the provider's own id for that
-- payment (a Stripe invoice id, or 'paypal:<sale id>'). The unique index is
-- what makes recording safe to repeat: two webhooks, a retry and the
-- backfill all land on the one row.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS source_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_source
  ON invoices (workspace_id, source, source_id) WHERE source IS NOT NULL AND source_id IS NOT NULL;
-- How far this membership's payments have been read from Stripe. NULL
-- means never: the membership-revenue cron picks those up, which is how
-- payments from before this existed get recorded.
ALTER TABLE client_memberships ADD COLUMN IF NOT EXISTS revenue_synced_to TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_client_memberships_revenue_unsynced
  ON client_memberships (created_at) WHERE revenue_synced_to IS NULL AND stripe_subscription_id IS NOT NULL;

-- Recurring invoices. Each row defines a template + schedule that
-- the daily cron uses to mint a fresh invoices row at every interval.
-- The template's items / tax / discount / notes get copied snapshot-
-- style into each generated invoice so the owner can edit the
-- template later without retroactively rewriting issued invoices.
--
-- cadence drives advancement of next_run_at. status='paused' skips
-- runs without ending the schedule; status='ended' closes it. When
-- auto_send is TRUE the generated invoice is sent + emailed
-- automatically; when FALSE it lands as a draft for owner review.
CREATE TABLE IF NOT EXISTS recurring_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  client_name TEXT,
  client_email TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  tax_rate NUMERIC(6,3) NOT NULL DEFAULT 0,
  discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes TEXT,
  cadence TEXT NOT NULL CHECK (cadence IN ('weekly','biweekly','monthly','quarterly','yearly')),
  next_run_at DATE NOT NULL,
  end_date DATE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','ended')),
  auto_send BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  last_invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
  occurrences_run INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_recurring_invoices_workspace
  ON recurring_invoices(workspace_id, status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_recurring_invoices_due
  ON recurring_invoices(next_run_at) WHERE status = 'active';

-- Goals + Tasks. Goals track progress against a target (revenue / clients /
-- sessions / custom). Tasks are simple to-dos; "smart" tasks of certain types
-- can auto-complete from app activity (e.g. send-invoice flips when an invoice
-- is sent to that client).
CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'generic' CHECK (type IN ('generic', 'message-client', 'send-invoice', 'send-document')),
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  done BOOLEAN NOT NULL DEFAULT FALSE,
  completed_at TIMESTAMPTZ,
  completed_auto BOOLEAN NOT NULL DEFAULT FALSE,
  due_date DATE,
  notes TEXT,
  source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_open ON tasks(workspace_id, done, due_date);

-- One-time (idempotent) cleanup of duplicate OPEN tasks. Ivy used to create
-- copy-paste duplicates that piled up in the dashboard "Your list" (now
-- deduped at write time in create_task). Keep the earliest open task per
-- (workspace, lowercased title, client); delete the later duplicates. After
-- it runs once there are no dups, so re-running on later deploys is a no-op.
DELETE FROM tasks t
  USING tasks keep
 WHERE t.done = FALSE AND keep.done = FALSE
   AND t.workspace_id = keep.workspace_id
   AND lower(t.title) = lower(keep.title)
   AND t.client_id IS NOT DISTINCT FROM keep.client_id
   AND (keep.created_at < t.created_at
        OR (keep.created_at = t.created_at AND keep.id < t.id));

CREATE TABLE IF NOT EXISTS goals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'custom' CHECK (type IN ('revenue', 'clients', 'sessions', 'custom')),
  target NUMERIC(12,2) NOT NULL,
  current_manual NUMERIC(12,2) NOT NULL DEFAULT 0,
  deadline DATE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_goals_workspace ON goals(workspace_id, deadline);

-- Rewards: per-workspace launched flag, rules, and redemptions log.
CREATE TABLE IF NOT EXISTS reward_settings (
  workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  launched_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS reward_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('visit', 'spend', 'referral', 'custom')),
  name TEXT NOT NULL,
  trigger_text TEXT,
  reward_text TEXT,
  threshold NUMERIC(12,2) NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_reward_rules_workspace ON reward_rules(workspace_id, active);

CREATE TABLE IF NOT EXISTS reward_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  rule_id UUID REFERENCES reward_rules(id) ON DELETE SET NULL,
  client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  client_name TEXT,
  reward_text TEXT,
  notes TEXT,
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_redemptions_workspace ON reward_redemptions(workspace_id, redeemed_at DESC);
-- Rewards lifecycle: 'issued' → owner has confirmed and notified the client,
-- but it hasn't been used yet; 'used' → client cashed it in; 'dismissed' →
-- owner ignored the auto-detected eligibility (still counts toward the
-- earned-vs-claimed math so the same milestone doesn't fire twice).
ALTER TABLE reward_redemptions ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'used';
ALTER TABLE reward_redemptions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE reward_redemptions ADD COLUMN IF NOT EXISTS used_at TIMESTAMPTZ;
ALTER TABLE reward_redemptions ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;
ALTER TABLE reward_redemptions ADD COLUMN IF NOT EXISTS auto_detected BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_redemptions_rule_client ON reward_redemptions(rule_id, client_id);
-- Rewards are an audit ledger ("Jane got 10% off in Feb") and need to
-- survive client deletion so disputes ("did I earn that reward?") can
-- still be answered. The original FK cascaded the row away when the
-- client was hard-deleted via the owner DELETE. client_name is already
-- denormalized so the row stays identifiable. Switch to SET NULL.
-- Idempotent: DROP CONSTRAINT IF EXISTS + re-add with new ON DELETE.
ALTER TABLE reward_redemptions DROP CONSTRAINT IF EXISTS reward_redemptions_client_id_fkey;
ALTER TABLE reward_redemptions
  ADD CONSTRAINT reward_redemptions_client_id_fkey
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL;

-- Bug-report channel for beta. Users hit 'Report a bug' from the
-- sidebar menu; we capture the URL they were on, user-agent, viewport,
-- app version, plus their description. The super-admin sees the
-- inbox in /admin -> Bug reports and triages by setting status +
-- admin_notes. user_id and workspace_id are ON DELETE SET NULL so
-- a deleted user's reports survive (we need the trail to track
-- whether we shipped the fix).
CREATE TABLE IF NOT EXISTS bug_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  user_email TEXT,                       -- snapshot at report time (survives delete)
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  url TEXT,                              -- which page the user was on
  title TEXT NOT NULL,
  body TEXT,
  severity TEXT NOT NULL DEFAULT 'minor'
    CHECK (severity IN ('info', 'minor', 'major', 'critical')),
  user_agent TEXT,                       -- browser + OS context for repro
  viewport TEXT,                         -- e.g. '375x812' for mobile-only bugs
  app_version TEXT,                      -- build sha or release tag if exposed
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'triaged', 'resolved', 'dismissed')),
  admin_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_bug_reports_status_recent
  ON bug_reports(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bug_reports_user_recent
  ON bug_reports(user_id, created_at DESC) WHERE user_id IS NOT NULL;

-- Ivy: AI assistant chat history. Each workspace owns its sessions; messages
-- live in a child table so we can stream and paginate later. Replies are
-- generated server-side (mock now, real Anthropic API later) so the secret
-- never reaches the browser.
CREATE TABLE IF NOT EXISTS ivy_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New chat',
  last_message_at TIMESTAMPTZ,
  last_message_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ivy_sessions_workspace ON ivy_sessions(workspace_id, last_message_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS ivy_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES ivy_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('me', 'ivy')),
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ivy_messages_session ON ivy_messages(session_id, created_at);

-- Ivy proactive suggestions ("Ivy noticed X → approve?"). A cron
-- (api/cron/ivy-agent.js) detects overnight signals per workspace (overdue
-- invoices, a quiet calendar, a new review, waiting leads) and inserts one
-- PENDING row per signal. The owner sees them in-app and either acts (opens Ivy
-- with the pre-filled prompt, which still runs through Ivy's normal confirm
-- gate) or dismisses. The unique dedupe_key encodes a per-day bucket so the cron
-- is idempotent and a signal never suggests more than once a day.
CREATE TABLE IF NOT EXISTS ivy_suggestions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  dedupe_key   TEXT NOT NULL,
  icon         TEXT,
  title        TEXT NOT NULL,
  detail       TEXT,
  prompt       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','dismissed')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acted_at     TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ivy_suggestions_dedupe ON ivy_suggestions(workspace_id, dedupe_key);
CREATE INDEX IF NOT EXISTS idx_ivy_suggestions_pending ON ivy_suggestions(workspace_id, status, created_at DESC);

-- Ivy durable memory. Freeform notes the owner asks Ivy to remember (rates,
-- busy season, preferences, decisions) so she carries context across sessions
-- instead of forgetting past the last ~10 turns. Owner-authored (same trust
-- level as their chat messages) and injected into every Ivy turn's context.
-- Capped per workspace in code (oldest pruned) to bound the injected prompt.
CREATE TABLE IF NOT EXISTS ivy_memory (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  content      TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ivy_memory_ws ON ivy_memory(workspace_id, created_at DESC);

-- Per-workspace Anthropic usage tracking. One row per (workspace, day, model)
-- so we can cap daily spend, surface usage in the UI, and later tier on plan.
CREATE TABLE IF NOT EXISTS ivy_usage (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  model TEXT NOT NULL,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  cache_creation_tokens BIGINT NOT NULL DEFAULT 0,
  request_count INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, day, model)
);
CREATE INDEX IF NOT EXISTS idx_ivy_usage_workspace ON ivy_usage(workspace_id, day DESC);

-- Every time Ivy's live reply fails and the owner gets the fallback text,
-- one row: what failed (status + provider message, redacted). Read by the
-- operator readiness page so a "the AI service had a hiccup" report can be
-- traced without digging through function logs. Pruned by db-prune.
CREATE TABLE IF NOT EXISTS ivy_failures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  status INT,
  error_name TEXT,
  message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ivy_failures_created ON ivy_failures(created_at DESC);
-- Platform-wide daily usage roll-up (Ivy global spend ceiling) sums today's
-- rows across every workspace; leading with the day column lets that SUM
-- index-seek instead of scanning the whole table.
CREATE INDEX IF NOT EXISTS idx_ivy_usage_day ON ivy_usage(day);

-- Global platform settings. Singleton row (id = 1) holds toggles that
-- aren't workspace-scoped - currently just the temporary "early access"
-- password gate that blocks signup/signin until the admin disables it.
-- When early_access_enabled = TRUE, the auth endpoints require a valid
-- gate cookie; otherwise normal flow.
CREATE TABLE IF NOT EXISTS app_settings (
  id INT PRIMARY KEY DEFAULT 1,
  early_access_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  early_access_password_hash TEXT,
  early_access_updated_at TIMESTAMPTZ,
  CONSTRAINT app_settings_singleton CHECK (id = 1)
);
INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Controlled-launch switch (separate from the early-access password gate).
--   'open'     - normal: anyone can sign up.
--   'waitlist' - pre-launch: signup is blocked; the public site shows the
--                waitlist landing page and captures emails only. Beta
--                testers bypass via the early-access password.
-- Default 'open' so existing + CI environments are unaffected until an
-- admin deliberately flips to 'waitlist' from /admin -> Settings.
-- waitlist_coupon_id caches the single shared Stripe coupon (20% off,
-- 12 months) minted once and reused for every waitlist signup - the
-- discount's exclusivity comes from the server-side email match at
-- signup, not from the coupon id being secret.
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS launch_mode TEXT NOT NULL DEFAULT 'open'
  CHECK (launch_mode IN ('open','waitlist'));
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS launch_mode_updated_at TIMESTAMPTZ;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS waitlist_coupon_id TEXT;

-- Pre-launch waitlist signups. One row per email captured on the public
-- waitlist landing page. Email is stored lower-cased; the functional
-- unique index dedupes case-insensitively and the public join endpoint
-- upserts (re-submitting the same email is a no-op success).
--   status: 'pending'   - captured, not yet emailed
--           'notified'  - received the launch announcement
--           'converted' - signed up for an account with this email
CREATE TABLE IF NOT EXISTS waitlist_signups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  name TEXT,
  source TEXT,
  ip TEXT,
  user_agent TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','notified','converted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notified_at TIMESTAMPTZ,
  converted_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  converted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_waitlist_signups_email ON waitlist_signups(LOWER(email));
CREATE INDEX IF NOT EXISTS idx_waitlist_signups_status_time ON waitlist_signups(status, created_at DESC);
-- Pre-launch waitlist v2: who they are, how to reach them, whether they
-- said yes to being contacted, and whether the operator invited them in.
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS first_name TEXT;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS last_name TEXT;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS contact_consent BOOLEAN;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ;
ALTER TABLE waitlist_signups ADD COLUMN IF NOT EXISTS unsubscribed_at TIMESTAMPTZ;
ALTER TABLE waitlist_signups DROP CONSTRAINT IF EXISTS waitlist_signups_status_check;
ALTER TABLE waitlist_signups ADD CONSTRAINT waitlist_signups_status_check
  CHECK (status IN ('pending','invited','notified','converted'));

-- Stamped when an owner signs up with an email that's on the waitlist.
-- billing/checkout.js reads this to pre-apply the shared 20%/12mo coupon.
-- A durable timestamp (not a boolean) so it doubles as "when granted" and
-- never expires - a waitlisted user who subscribes weeks later still gets it.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS waitlist_discount_at TIMESTAMPTZ;

-- Project / engagement layer. Groups bookings + invoices + quotes +
-- documents under a named engagement so project-based service providers
-- (photographers, designers, consultants) can see "Smith wedding" as
-- a single unit rather than three loose artifacts against the Smith
-- client row. Session-based providers (trainers, stylists) can ignore
-- this surface - every artifact remains workable without a project.
CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('planning', 'active', 'on_hold', 'completed', 'cancelled')),
  color TEXT,
  starts_at DATE,
  ends_at DATE,
  amount_quoted NUMERIC(12,2),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_projects_workspace_client
  ON projects(workspace_id, client_id);
CREATE INDEX IF NOT EXISTS idx_projects_workspace_status_updated
  ON projects(workspace_id, status, updated_at DESC);

-- Optional artifact → project link. ON DELETE SET NULL so deleting a
-- project doesn't cascade-delete invoices/bookings/docs underneath.
ALTER TABLE bookings  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE invoices  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE quotes    ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_bookings_project  ON bookings(project_id)  WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_project  ON invoices(project_id)  WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quotes_project    ON quotes(project_id)    WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id) WHERE project_id IS NOT NULL;

-- Workflows / automation. Owner defines a rule: "when X happens, do Y."
--
-- trigger_type values (v1):
--   lead_created      - a client was inserted with stage='lead'
--   client_created    - any new client row
--   client_inactive   - client has not had a booking in trigger_config.daysInactive days
--   booking_completed - a booking's end time has passed and it wasn't cancelled
--
-- actions is an array. Each entry shape:
--   { type: 'send_email' | 'send_sms' | 'create_task' | 'send_document',
--     config: { subject?, body?, taskTitle?, templateId?, ... } }
--
-- Tokens supported in body/subject text: {{firstName}}, {{clientName}},
-- {{businessName}}, {{ownerName}}. Resolved at execution time.
CREATE TABLE IF NOT EXISTS workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  trigger_type TEXT NOT NULL
    CHECK (trigger_type IN ('lead_created', 'client_created', 'client_inactive', 'booking_completed')),
  trigger_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_workflows_workspace_trigger
  ON workflows(workspace_id, trigger_type) WHERE enabled = TRUE;
CREATE INDEX IF NOT EXISTS idx_workflows_workspace_updated
  ON workflows(workspace_id, updated_at DESC);

-- Audit log for each workflow execution. Lets owners see "did the
-- birthday email actually go out?" without grepping server logs.
CREATE TABLE IF NOT EXISTS workflow_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'skipped', 'partial', 'waiting', 'stopped')),
  action_results JSONB NOT NULL DEFAULT '[]'::jsonb,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow
  ON workflow_runs(workflow_id, triggered_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workspace
  ON workflow_runs(workspace_id, triggered_at DESC);
-- Dedupe: prevent firing the same workflow twice for the same client on
-- the same calendar day (saves an email storm if a row gets touched
-- multiple times). Soft constraint - the executor checks before insert.
-- Anchored to UTC so the date cast is IMMUTABLE (a bare ::date cast
-- depends on session timezone and Postgres rejects it in index
-- expressions).
CREATE INDEX IF NOT EXISTS idx_workflow_runs_dedupe
  ON workflow_runs(workflow_id, client_id, ((triggered_at AT TIME ZONE 'UTC')::date))
  WHERE client_id IS NOT NULL;
-- Update the status CHECK constraint on existing workflow_runs rows so
-- previously-deployed databases accept the new 'waiting' + 'stopped'
-- statuses. CREATE TABLE IF NOT EXISTS won't refresh the constraint.
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('succeeded', 'failed', 'skipped', 'partial', 'waiting', 'stopped'));

-- Deferred-action queue for workflows that include a wait_step. When
-- a workflow's action list hits a wait_step, we stop executing,
-- snapshot the client + remaining context, and INSERT a row here with
-- resume_at = NOW() + the wait interval. The workflows cron picks up
-- rows where resume_at <= NOW() and resumes the workflow from
-- next_action_index.
--
-- client_snapshot stores name/email/phone/sms_consent_at/tags as they
-- were when the run paused. Resume re-reads the LIVE clients row (so
-- tag conditions see tags added during the wait and a deleted client
-- ends the run); the snapshot is only the fallback when the run never
-- had a client row.
CREATE TABLE IF NOT EXISTS workflow_pending_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  client_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  next_action_index INT NOT NULL DEFAULT 0,
  resume_at TIMESTAMPTZ NOT NULL,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_workflow_pending_resume
  ON workflow_pending_runs(resume_at);
CREATE INDEX IF NOT EXISTS idx_workflow_pending_workflow
  ON workflow_pending_runs(workflow_id);

-- One automation run at a time per (automation, client, day or booking)
-- and per waiting run. The runner checks for an earlier run, sends, then
-- records the run; two runs that overlap both passed the check and both
-- sent. A run now takes its row here in ONE statement before it starts
-- and removes it when it ends; a second run that finds a live row skips.
-- expires_at frees a row whose run was cut off (api/_lib/workflows.js).
CREATE TABLE IF NOT EXISTS workflow_run_leases (
  lease_key TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

-- Multi-staff / chair rental. Workspace owners who hire (or share
-- chair space with) other practitioners can model each as a staff_member
-- row. Bookings get a staff_id so each practitioner's calendar can be
-- filtered independently. user_id is optional - staff who claim a
-- portal account get linked so they can see their own appointments
-- via /me. owner_managed=TRUE means the workspace owner inputs all
-- changes (no portal login needed); FALSE means the staff member has
-- their own login (future v2).
CREATE TABLE IF NOT EXISTS staff_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  role TEXT,
  color TEXT,
  hourly_rate NUMERIC(12,2),
  commission_rate NUMERIC(5,2),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  owner_managed BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_staff_members_workspace
  ON staff_members(workspace_id, active);
CREATE INDEX IF NOT EXISTS idx_staff_members_user
  ON staff_members(user_id) WHERE user_id IS NOT NULL;

-- Optional staff assignment on each booking. NULL = owner (the
-- workspace's original solo practitioner). The Calendar UI lets the
-- owner filter by staff_id to see one practitioner's schedule at a time.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS staff_id UUID
  REFERENCES staff_members(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_bookings_staff_date
  ON bookings(workspace_id, staff_id, date) WHERE staff_id IS NOT NULL;

-- Onboarding progress per user. Tracks which step they're on, which
-- steps they've finished, and which they explicitly skipped. The actual
-- form data (business name, services, etc.) lives in its real table
-- (calendar_settings, services, etc.) - this column only tracks the
-- wizard's navigational state so we can resume mid-flow.
--
-- Shape:
--   {
--     currentStep: 'services',
--     completedSteps: ['welcome', 'business'],
--     skippedSteps: ['branding'],
--     lastActiveAt: '2026-...'
--   }
--
-- Dismissed checklist items (post-onboarding) also live here so the
-- dashboard "Finish setting up" card doesn't keep nagging once an
-- owner waves off a recommendation.
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_state JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Owner-stated profile captured during the onboarding "About you" step.
-- Distinct from onboarding_state (navigation only) and calendar_settings
-- (booking/branding config): this holds the marketing + intent answers
-- that (a) feed Ivy's per-owner personalization and (b) roll up into the
-- admin onboarding-insights aggregates. The preset_* columns hold a
-- known option id (aggregatable); the *_other / ideal_client columns
-- hold free text (fed to Ivy, never shown in admin aggregates).
CREATE TABLE IF NOT EXISTS workspace_profile (
  workspace_id     UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  goal             TEXT,   -- preset id: grow_revenue|more_clients|save_time|look_pro
  goal_other       TEXT,
  challenge        TEXT,   -- preset id: leads|no_shows|getting_paid|organized|marketing
  challenge_other  TEXT,
  ideal_client     TEXT,   -- free text
  heard_from        TEXT,  -- preset id: instagram|tiktok|google|referral
  heard_from_other  TEXT,
  stage            TEXT,   -- preset id: starting|side_hustle|established|scaling
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Multi-select arrays. The single-value columns above are kept in sync
-- with the FIRST array entry so legacy readers (admin Overview aggregates,
-- workspaceContext for Ivy) keep working without a refactor. New readers
-- should use the *_ids arrays.
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS goal_ids       JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS challenge_ids  JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS heard_from_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS stage_ids      JSONB NOT NULL DEFAULT '[]'::jsonb;

-- ─── Performance indexes added 2026-05 after a query audit ───────────
-- Each one targets a frequently-run query that was either doing a
-- partial-index miss or a table scan. Single-column FK indexes also
-- speed up cascades on workspace/client/user deletes.

-- hasConflict() runs on every booking attempt. Without start_min/end_min
-- in the index, it filtered by (workspace_id, date) then did an in-memory
-- range scan on the rest. The partial index excludes cancelled bookings
-- so it stays tight as the table grows. Includes service_id so the
-- group-capacity check ("same slot, same service") is index-served too.
CREATE INDEX IF NOT EXISTS idx_bookings_slot_lookup
  ON bookings(workspace_id, date, start_min, end_min, service_id)
  WHERE cancelled_at IS NULL;

-- Client-side query "show me my bookings" + per-client metrics aggregation.
CREATE INDEX IF NOT EXISTS idx_bookings_client
  ON bookings(client_id) WHERE client_id IS NOT NULL;

-- Service-cascade: ON DELETE SET NULL on services scans bookings without
-- this. Also speeds up "all bookings for this service" reports.
CREATE INDEX IF NOT EXISTS idx_bookings_service
  ON bookings(service_id) WHERE service_id IS NOT NULL;

-- doc-reminders cron filters (status='sent') AND (sent_at <= NOW() - 3 days).
-- The existing (workspace_id, status) index helps per-workspace queries
-- but the cron scans across workspaces; the time-range filter became a
-- full scan over all 'sent' docs. Partial index keyed on sent_at sorts
-- exactly what the cron asks for.
CREATE INDEX IF NOT EXISTS idx_documents_sent_pending
  ON documents(sent_at)
  WHERE status = 'sent' AND sent_at IS NOT NULL;

-- documents.recipient_client_id is used by /api/clients/analytics + the
-- doc-reminders cron's per-client signer lookup. Partial because most
-- legacy single-signer docs leave this NULL.
CREATE INDEX IF NOT EXISTS idx_documents_recipient_client
  ON documents(recipient_client_id) WHERE recipient_client_id IS NOT NULL;

-- /api/finance dashboard rollups filter invoices by paid_at >= start-of-
-- month / start-of-year. Without an index the rollup scans every paid
-- invoice in the workspace. Partial because draft/sent rows always have
-- NULL paid_at.
CREATE INDEX IF NOT EXISTS idx_invoices_workspace_paid_at
  ON invoices(workspace_id, paid_at DESC)
  WHERE paid_at IS NOT NULL;

-- idx_clients_workspace_email is created higher up (with lower(email)
-- for defensive case-insensitive lookups even if a write path forgets
-- to lowercase). Removed the duplicate definition here; CREATE INDEX
-- IF NOT EXISTS would have no-op'd on the second one's name match
-- anyway, but two conflicting expression sets in the source confused
-- new readers about which form actually applies.

-- ─── Global search (Cmd+K) trigram indexes ──────────────────────────
-- /api/search runs leading-wildcard ILIKE '%q%' across clients,
-- invoices, and bookings. Without trigram GIN indexes those are full
-- sequential scans per keystroke per workspace - fine at hundreds of
-- rows, multi-hundred-ms at thousands. pg_trgm is already enabled
-- above (idx_services_name_trgm). gin_trgm_ops makes '%foo%' index-
-- backed. We index the columns search actually filters on.
CREATE INDEX IF NOT EXISTS idx_clients_name_trgm
  ON clients USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_clients_email_trgm
  ON clients USING gin (email gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_invoices_clientname_trgm
  ON invoices USING gin (client_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_invoices_number_trgm
  ON invoices USING gin (number gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_bookings_clientname_trgm
  ON bookings USING gin (client_name gin_trgm_ops);

-- Dunning cron + admin scans filter workspaces by past-due state across
-- ALL tenants. A partial index keeps that a small index scan instead of
-- a full workspaces seq-scan as the tenant count grows.
CREATE INDEX IF NOT EXISTS idx_workspaces_dunning
  ON workspaces(subscription_past_due_since)
  WHERE subscription_status = 'past_due' AND subscription_suspended_at IS NULL;

-- ─── Multi-currency invoicing ────────────────────────────────────────
-- Until now every invoice was implicitly USD (the platform shipped
-- US-first). Going global requires per-invoice currency stamped at
-- creation time - owners might invoice some clients in USD, others
-- in EUR. Default copied from workspace's finance_settings.currency
-- so existing workflows don't change; explicit override per invoice.
--
-- Codes are ISO 4217 (USD, EUR, GBP, ...). 3-char check enforces
-- shape; no list-membership check at the DB level - payment
-- providers will reject anything they don't support.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_currency_format;
ALTER TABLE invoices ADD CONSTRAINT invoices_currency_format
  CHECK (currency ~ '^[A-Z]{3}$');

-- Recurring templates and quotes too - same logic, copy from
-- workspace default at creation.
ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';

-- ─── Materialized invoice total (Phase S1 §1.2) ─────────────────────
-- The /api/finance dashboard used to expand jsonb_array_elements(items)
-- for every invoice in the workspace, per page load. At 1K invoices the
-- response was already in the seconds; at 10K it became unusable. New
-- column total is kept in sync by a BEFORE-trigger, so every callsite
-- that does an INSERT/UPDATE on items/tax_rate/discount stays unchanged.
-- The dashboard query becomes a single SUM(total) FILTER (WHERE status=...).
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS total NUMERIC(12,2) NOT NULL DEFAULT 0;

-- plpgsql is in the default extension set on Neon; no CREATE EXTENSION
-- needed. CREATE OR REPLACE is idempotent across migrator passes.
CREATE OR REPLACE FUNCTION invoices_compute_total() RETURNS trigger AS $$
DECLARE
  v_subtotal numeric;
BEGIN
  SELECT COALESCE(SUM((it->>'quantity')::numeric * (it->>'rate')::numeric), 0)
    INTO v_subtotal
    FROM jsonb_array_elements(COALESCE(NEW.items, '[]'::jsonb)) it;
  NEW.total := ROUND(
    GREATEST(v_subtotal - COALESCE(NEW.discount, 0), 0)
    * (1 + COALESCE(NEW.tax_rate, 0) / 100),
    2
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- DROP-then-CREATE keeps the trigger definition fresh if we ever tweak
-- the function signature; without the drop, ADD TRIGGER would silently
-- be skipped on second run because Postgres has no IF NOT EXISTS for
-- triggers (until v14, partial support since).
DROP TRIGGER IF EXISTS invoices_total_trg ON invoices;
CREATE TRIGGER invoices_total_trg
  BEFORE INSERT OR UPDATE OF items, tax_rate, discount ON invoices
  FOR EACH ROW EXECUTE FUNCTION invoices_compute_total();

-- One-time backfill for rows written before the trigger existed. The
-- 0-default guarantees the column is populated; this corrects any rows
-- still at zero where items would compute non-zero. Bumping items =
-- items triggers the recompute. Safe on re-runs: rows already correct
-- get recomputed to the same value.
UPDATE invoices SET items = items
WHERE total = 0 AND items <> '[]'::jsonb;

-- Money-sanity CHECKs. The app layer (finance.js / recurring.js)
-- already enforces these, but a DB-level guard stops a buggy or direct
-- write from storing negative money / an out-of-range tax rate.
-- gift_cards / memberships already carry their own non-negative CHECKs;
-- invoices did not. Added NOT VALID so a populated table with any
-- legacy out-of-range row can't block the migration - the constraint
-- still enforces on every INSERT/UPDATE from here on.
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_amounts_nonneg;
ALTER TABLE invoices ADD CONSTRAINT invoices_amounts_nonneg
  CHECK (
    discount >= 0
    AND COALESCE(paid_amount, 0) >= 0
    AND refunded_amount >= 0
    AND total >= 0
    AND tax_rate >= 0 AND tax_rate <= 100
  ) NOT VALID;

-- ─── Scaling-readiness composite indexes (Phase S2) ──────────────────
-- These narrow hot-path scans that previously fell back to broader
-- indexes + post-filter. Each one closes a specific bottleneck the
-- thousands-of-users audit surfaced (see plan, §2.6).

-- booking-reminders cron + calendar window queries filter active
-- bookings by date. Existing idx_bookings_workspace_date doesn't have
-- the cancelled_at predicate, so at 1M+ rows the cron does extra index
-- scans. Partial index excludes cancelled rows entirely.
CREATE INDEX IF NOT EXISTS idx_bookings_ws_date_active
  ON bookings(workspace_id, date)
  WHERE cancelled_at IS NULL;

-- invoice-overdue cron filters by (status='sent'|'overdue', due_date
-- < today). Existing idx_invoices_workspace_status doesn't include
-- due_date, so it scans every sent invoice to find the overdue subset.
CREATE INDEX IF NOT EXISTS idx_invoices_ws_status_due
  ON invoices(workspace_id, status, due_date)
  WHERE status IN ('sent', 'overdue');

-- /api/me pending-docs count and /api/me/documents both filter
-- (recipient_client_id, status='sent'). Existing
-- idx_documents_recipient_client doesn't include status.
CREATE INDEX IF NOT EXISTS idx_documents_recipient_status
  ON documents(recipient_client_id, status)
  WHERE recipient_client_id IS NOT NULL;

-- The pending-reviews count in /api/me runs a NOT EXISTS subquery
-- against reviews keyed by booking_id. Without an index the planner
-- does a nested loop scan, which becomes O(N×M) at scale.
CREATE INDEX IF NOT EXISTS idx_reviews_booking
  ON reviews(booking_id);

-- workflows.js evaluator query: filter by trigger_type AND enabled.
-- Existing idx_workflows_workspace_trigger doesn't filter by enabled,
-- so disabled workflows still get scanned at every cron tick.
CREATE INDEX IF NOT EXISTS idx_workflows_enabled_trigger
  ON workflows(trigger_type)
  WHERE enabled = TRUE;

-- ─── Hot-path indexes (100k scale audit) ─────────────────────────────
-- NOTE for future additions: these run fast because the tables are still
-- small. Once bookings/invoices/messages are multi-million-row, a plain
-- CREATE INDEX takes a write-blocking lock for the whole build — add new
-- indexes on those tables with CREATE INDEX CONCURRENTLY (it can't run in a
-- txn, which suits this no-transaction migration path) to avoid a deploy-time
-- write outage.

-- The "quiet clients" anti-join in ivy.js (workspaceContext + buildBriefing,
-- run on every dashboard/Ivy load) resolves message_threads by
-- (workspace_id, client_id); the only thread index leads with last_message_at,
-- so the join degenerates to a scan. (The recency side is already served by
-- idx_messages_thread(thread_id, created_at).)
CREATE INDEX IF NOT EXISTS idx_threads_ws_client
  ON message_threads(workspace_id, client_id);

-- Messages tab + global search sort threads by
-- COALESCE(last_message_at, created_at) DESC, which idx_threads_workspace_recent
-- (a bare last_message_at index) can't serve — so a full per-workspace sort runs
-- each load. Expression index matches the ORDER BY exactly.
CREATE INDEX IF NOT EXISTS idx_threads_ws_last_activity
  ON message_threads(workspace_id, (COALESCE(last_message_at, created_at)) DESC);

-- "Recent" lists sort by created_at DESC with no matching index today, so each
-- one sorts the workspace's whole row set: clients feeds the workflow-suggestion
-- detector + briefing (LIMIT 20/5 recent), the dashboard/search feed recent
-- bookings + invoices. Composite (workspace_id, created_at DESC) lets them seek.
CREATE INDEX IF NOT EXISTS idx_clients_ws_created  ON clients(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bookings_ws_created ON bookings(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_ws_created ON invoices(workspace_id, created_at DESC);

-- ─── Webhook event deduplication (§2.7) ──────────────────────────────
-- Today each webhook handler checks application state ("is the invoice
-- already paid?") to decide whether to skip a duplicate event. Fine at
-- low volume; race-prone when the handler crashes mid-write and the
-- provider retries. Now every handler INSERTs a row keyed by
-- (provider, event_id) at the top of the request; ON CONFLICT DO
-- NOTHING short-circuits the second attempt.
CREATE TABLE IF NOT EXISTS webhook_event_dedup (
  provider     TEXT        NOT NULL,
  event_id     TEXT        NOT NULL,
  workspace_id UUID,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, event_id)
);
-- When the handler finished with the event. A claim (the row) is written
-- before the work; this is stamped after it (api/_lib/webhookDedup.js). A
-- claim that never completed can be taken over by a later delivery, so a
-- function stopped part way no longer loses the event.
--
-- DEFAULT NOW() is deliberate: adding the column stamps every row that
-- already existed as complete (they were all handled under the old rule),
-- once, at the moment the column is added. New claims write NULL
-- explicitly.
ALTER TABLE webhook_event_dedup ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ DEFAULT NOW();
-- Retention sweep filters by processed_at < NOW() - 90 days.
CREATE INDEX IF NOT EXISTS idx_webhook_event_dedup_processed
  ON webhook_event_dedup(processed_at);

-- ─── Per-workspace daily usage counters (§2.8) ───────────────────────
-- Caps the blast radius of an abusive / compromised workspace: one
-- rogue owner cannot burn the shared Resend or Twilio sender
-- reputation by spamming. Counter increments atomically via
-- INSERT ... ON CONFLICT DO UPDATE so parallel sends from the same
-- workspace race-safely on the row. Keyed by (workspace_id,
-- counter_key, day) so historical counts stay around for the admin
-- dashboard; a retention cron prunes rows older than 90 days.
CREATE TABLE IF NOT EXISTS daily_usage_counters (
  workspace_id UUID    NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  counter_key  TEXT    NOT NULL,
  day          DATE    NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, counter_key, day)
);
-- Retention sweep filters by day < CURRENT_DATE - 90.
CREATE INDEX IF NOT EXISTS idx_daily_usage_counters_day
  ON daily_usage_counters(day);

-- ─── Client-side idempotency records ─────────────────────────────────
-- Lets POST endpoints accept an Idempotency-Key header (matches
-- Stripe's contract). First call: handler runs, response cached.
-- Retries within TTL: cached response returned without re-running
-- the handler. Prevents network-retry storms from creating
-- duplicate bookings / invoices / messages.
--
-- Scoped by (user_id_or_anon, key) so two tenants can't collide
-- on the same key. Pruned at 24h+grace by the db-prune cron.
CREATE TABLE IF NOT EXISTS idempotency_records (
  scope            TEXT        NOT NULL,
  key              TEXT        NOT NULL,
  request_hash     TEXT,
  response_status  INTEGER,
  response_body    JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope, key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_records_created
  ON idempotency_records(created_at);

-- ─── Cron run history (observability) ────────────────────────────────
-- Every cron stamps a row here on completion. The admin dashboard
-- reads from this to chart per-cron runtime, success/failure rate,
-- and "items processed" - without it, the only way to debug a
-- slow/failing cron at scale is to grep Vercel function logs.
-- Pruned by the db-prune cron at 30 days (crons fire daily; 30 runs
-- per cron is enough for trend spotting without ballooning the table).
CREATE TABLE IF NOT EXISTS cron_runs (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT        NOT NULL,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at   TIMESTAMPTZ,
  duration_ms   INTEGER,
  ok            BOOLEAN,
  metrics       JSONB       NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_name_finished
  ON cron_runs(name, finished_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_cron_runs_finished
  ON cron_runs(finished_at DESC NULLS LAST);

-- ─── Schema migration history ────────────────────────────────────────
-- The migrator (api/admin/migrate.js) applies every statement in this
-- file on every run. To get observability without changing the
-- idempotent-ALTER pattern, we record each statement's SHA + apply
-- result here. Re-runs skip statements whose hash already shows
-- applied=true; changed statements (the SHA changed because someone
-- edited them) get retried. Failures stamp last_attempted_at + the
-- error message so admin can see exactly which statement is stuck.
--
-- Bootstrap: this table itself is in the schema, so on a brand-new DB
-- the migrator can't reference it until after its own statement
-- applies. The migrator handles that - wraps the bookkeeping insert
-- in try/catch and silently skips if the table doesn't exist yet.
CREATE TABLE IF NOT EXISTS schema_migrations (
  statement_hash   TEXT PRIMARY KEY,
  first_applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  apply_count      INTEGER NOT NULL DEFAULT 1,
  applied          BOOLEAN NOT NULL,
  error_message    TEXT,
  statement_preview TEXT
);
CREATE INDEX IF NOT EXISTS idx_schema_migrations_applied
  ON schema_migrations(applied, last_attempt_at DESC);

-- ─── Discover page precomputed snapshot ──────────────────────────────
-- /api/me/discover used to run ~8 subqueries per workspace in the
-- result (service_count, min/max_price, cover_photo_url, site_handle,
-- review_count, rating_avg, services aggregation). At 200 results
-- that's 1600 subqueries per page load.
--
-- This table caches the static-derived fields, refreshed by the
-- discover-refresh cron every 15 min. The discover endpoint now
-- JOINs this instead of running the subqueries.
--
-- 15-min staleness window is acceptable for a directory page - when
-- an owner adds a service, it appears in discover by the next
-- refresh.
CREATE TABLE IF NOT EXISTS discover_snapshots (
  workspace_id   UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  service_count  INTEGER NOT NULL DEFAULT 0,
  min_price      NUMERIC,
  max_price      NUMERIC,
  cover_photo_url TEXT,
  site_handle    TEXT,
  review_count   INTEGER NOT NULL DEFAULT 0,
  rating_avg     NUMERIC,
  refreshed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_discover_snapshots_refreshed
  ON discover_snapshots(refreshed_at);

-- ─── Group chat (cohort threads: owner + many clients) ───────────────
-- Parallel to message_threads/messages so the 1:1 flow stays untouched.
-- A group thread has many client members (group_thread_members) and
-- many messages (group_messages); the owner is implicit (workspace owner).
--
-- mode='open'      → clients see each other + can reply
-- mode='broadcast' → owner posts only; members list hidden from clients
CREATE TABLE IF NOT EXISTS group_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  mode TEXT NOT NULL DEFAULT 'open' CHECK (mode IN ('open', 'broadcast')),
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  unread_biz INT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  last_message_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_group_threads_workspace_recent
  ON group_threads(workspace_id, archived, last_message_at DESC NULLS LAST);

-- workspace_id denormalized for defense-in-depth: every member query
-- filters by it so a cross-tenant client_id can't be joined to a group
-- in another workspace even if FK constraints alone would prevent it.
CREATE TABLE IF NOT EXISTS group_thread_members (
  thread_id UUID NOT NULL REFERENCES group_threads(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  left_at TIMESTAMPTZ,
  unread_count INT NOT NULL DEFAULT 0,
  last_read_at TIMESTAMPTZ,
  muted BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (thread_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_group_thread_members_client_active
  ON group_thread_members(client_id, workspace_id) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_group_thread_members_thread_active
  ON group_thread_members(thread_id) WHERE left_at IS NULL;
-- When the BUSINESS removed this member (left_at alone cannot tell that
-- from a member who left by themselves). An invite link made before this
-- time no longer lets them back in; a newer link, or the owner adding
-- them again (which clears it), does. NULL on every existing row.
ALTER TABLE group_thread_members ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;

-- sender='biz' → workspace owner; sender_client_id NULL
-- sender='client' → sender_client_id = the speaking client (must be a member)
-- sender='system' → ambient ("Alice joined", "Bob left"); sender_client_id NULL
CREATE TABLE IF NOT EXISTS group_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id UUID NOT NULL REFERENCES group_threads(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('biz', 'client', 'system')),
  sender_client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  text TEXT,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  kind TEXT,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_group_messages_thread_time
  ON group_messages(thread_id, created_at);

-- Threaded replies: parent_message_id points at the message being replied
-- to. NULL = top-level. Indexed so a thread-view query "all replies to msg X"
-- is a single scan.
ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS parent_message_id UUID
  REFERENCES group_messages(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_group_messages_parent
  ON group_messages(parent_message_id) WHERE parent_message_id IS NOT NULL;

-- Emoji reactions. One row per (message, reactor, emoji) - same client/owner
-- can react with multiple emojis but only once with each. Reactor key is
-- either a clients.id (sender_client_id) OR the literal string 'biz' meaning
-- the workspace owner (we don't need user-level identity since there's only
-- one owner per workspace).
CREATE TABLE IF NOT EXISTS group_message_reactions (
  message_id UUID NOT NULL REFERENCES group_messages(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  reactor_client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  is_owner BOOLEAN NOT NULL DEFAULT FALSE,
  emoji TEXT NOT NULL CHECK (length(emoji) BETWEEN 1 AND 16),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- One reaction per reactor per emoji per message. Two unique indexes
  -- (one for clients, one for owner) because UNIQUE NULLS NOT DISTINCT
  -- isn't available across all PG versions.
  UNIQUE (message_id, reactor_client_id, emoji)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_group_message_reactions_owner_uniq
  ON group_message_reactions(message_id, emoji) WHERE is_owner = TRUE;
CREATE INDEX IF NOT EXISTS idx_group_message_reactions_message
  ON group_message_reactions(message_id);

-- @mentions resolved at send time. Lets us boost the recipient's
-- notification ("Alice mentioned you") AND render the mention as a chip
-- in the message body. Storing the resolved client_id (vs re-parsing on
-- read) means a rename of the mentioned client doesn't break old @mentions.
CREATE TABLE IF NOT EXISTS group_message_mentions (
  message_id UUID NOT NULL REFERENCES group_messages(id) ON DELETE CASCADE,
  mentioned_client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  is_owner_mention BOOLEAN NOT NULL DEFAULT FALSE,
  display_name TEXT,
  PRIMARY KEY (message_id, mentioned_client_id)
);
CREATE INDEX IF NOT EXISTS idx_group_message_mentions_client
  ON group_message_mentions(mentioned_client_id);

-- Invite-by-link: owner generates a one-time-use-ish token (configurable
-- max_uses + expires_at). Accepting joins the user's clients-row to the
-- group. Token is sha256-hashed at rest - we never store the plaintext
-- value the URL carries.
CREATE TABLE IF NOT EXISTS group_invite_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id UUID NOT NULL REFERENCES group_threads(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  max_uses INT NOT NULL DEFAULT 50,
  used_count INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_group_invite_tokens_thread
  ON group_invite_tokens(thread_id) WHERE revoked_at IS NULL;

-- Per-user digest preferences. opt_in_groups defaults to TRUE so users
-- who never touch settings still get the daily group-chat summary
-- (everything else is unaffected - direct messages keep instant push).
-- Per-thread mute is already in group_thread_members.muted.
ALTER TABLE users ADD COLUMN IF NOT EXISTS digest_groups_daily BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS digest_last_sent_at TIMESTAMPTZ;

-- ─── Client ↔ client direct messages ─────────────────────────────────
-- Permission rule: two clients can DM each other only if they share at
-- least one active group_thread_members row in the SAME workspace. The
-- thread row gates that at start; subsequent sends re-check.
--
-- Owner cannot see these threads - there is no /api/messages/dms
-- endpoint. The owner-side admin support inbox only ever surfaces a
-- DM if the recipient explicitly reports a message (which creates a
-- support_messages row with kind='report').
--
-- We always store the pair with client_a_id < client_b_id so (a,b) and
-- (b,a) collapse to the same row. The UNIQUE constraint enforces it.
CREATE TABLE IF NOT EXISTS client_dm_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_a_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  client_b_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  last_message_at TIMESTAMPTZ,
  last_message_preview TEXT,
  unread_a INT NOT NULL DEFAULT 0,
  unread_b INT NOT NULL DEFAULT 0,
  -- Per-side archive flag for "leave" semantics - hides the thread from
  -- that client's list without losing history for the other side. Re-
  -- messaging un-archives automatically.
  archived_a BOOLEAN NOT NULL DEFAULT FALSE,
  archived_b BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (client_a_id < client_b_id),
  UNIQUE (workspace_id, client_a_id, client_b_id)
);
CREATE INDEX IF NOT EXISTS idx_client_dm_threads_a
  ON client_dm_threads(client_a_id, archived_a, last_message_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_client_dm_threads_b
  ON client_dm_threads(client_b_id, archived_b, last_message_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS client_dm_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id UUID NOT NULL REFERENCES client_dm_threads(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sender_client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  text TEXT,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  parent_message_id UUID REFERENCES client_dm_messages(id) ON DELETE SET NULL,
  reported_at TIMESTAMPTZ,
  reported_by_client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_client_dm_messages_thread
  ON client_dm_messages(thread_id, created_at);

-- Block: prevents the blocked client from sending DMs to the blocker.
-- Asymmetric - a block does not automatically reciprocate, but the
-- blocker also won't see the blocked client's existing messages
-- (we filter at fetch). Same workspace scope as the underlying group.
CREATE TABLE IF NOT EXISTS client_dm_blocks (
  blocker_client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  blocked_client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (blocker_client_id, blocked_client_id)
);
CREATE INDEX IF NOT EXISTS idx_client_dm_blocks_blocked
  ON client_dm_blocks(blocked_client_id);

-- Mute: muter still receives muted's messages in the thread, but no
-- push notification. Symmetric to "muted" on group_thread_members.
CREATE TABLE IF NOT EXISTS client_dm_mutes (
  muter_client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  muted_client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (muter_client_id, muted_client_id)
);

-- Report kind on support_messages so DM-reports route to Ivy admin's
-- support tab tagged 'report' (separate from normal user-↔-admin chat).
ALTER TABLE support_messages ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE support_messages ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS idx_support_messages_kind
  ON support_messages(kind) WHERE kind IS NOT NULL;

-- ─── Ivy nudges (proactive owner alerts) ─────────────────────────────
-- The ivy-nudges cron emits owner pushes for situations that would
-- otherwise stay silent: a client message left unanswered for >24h,
-- a previously-active client going quiet for 14+ days. Each (workspace,
-- client, kind) combo dedups for COOLDOWN_DAYS so a single situation
-- doesn't re-ping daily.
CREATE TABLE IF NOT EXISTS ivy_nudges_fired (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id    UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('awaiting_reply', 'gone_quiet')),
  fired_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, client_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_ivy_nudges_fired_recent
  ON ivy_nudges_fired(fired_at DESC);

-- ─── Online product orders ───────────────────────────────────────────
-- Separate from pos_sales (which is in-person walk-in only) so the
-- online checkout pipeline can grow its own status enum (pending →
-- paid → cancelled → refunded), webhook reconciliation, and per-
-- customer history without distorting the POS reporting.
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  -- Snapshot of the cart at checkout time so a later product rename
  -- or price change doesn't rewrite history. items[] = [{productId, name, qty, rate}]
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax NUMERIC(12,2) NOT NULL DEFAULT 0,
  total NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'cancelled', 'refunded')),
  stripe_session_id TEXT,
  stripe_payment_intent TEXT,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_orders_workspace_recent
  ON orders(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_client
  ON orders(client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_session
  ON orders(stripe_session_id) WHERE stripe_session_id IS NOT NULL;

-- discover_snapshots gains a has_products flag so the Discover page
-- can offer a "Sells products" filter without a per-row product
-- subquery. Refreshed by the existing /api/cron/discover-refresh
-- cron (15-min cadence).
ALTER TABLE discover_snapshots ADD COLUMN IF NOT EXISTS has_products BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_discover_snapshots_has_products
  ON discover_snapshots(has_products) WHERE has_products = TRUE;

-- Per-service availability override. NULL means the service inherits the
-- workspace's general availability (calendar_settings.availability). When
-- set, the same { "0": [], "1": [{start, end}], ... } shape applies but
-- is intersected with the workspace windows at slot-compute time, so a
-- service can only narrow availability, never expand outside business hours.
ALTER TABLE services ADD COLUMN IF NOT EXISTS availability JSONB;

-- Public package self-checkout: visitors buying a bundle from the public
-- booking link mint a one-time Stripe Checkout session. Storing the
-- session id on the provisioned client_packages row gives the webhook
-- handler a hard idempotency key so a duplicate checkout.session.completed
-- event (retry, replay, function cold-start race) can't double-provision
-- credits. Owner-sold packages have NULL here.
ALTER TABLE client_packages ADD COLUMN IF NOT EXISTS stripe_session_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_client_packages_stripe_session
  ON client_packages(stripe_session_id) WHERE stripe_session_id IS NOT NULL;

-- Refund sync for purchases that have no invoice row. A refund issued from
-- the payment dashboard arrives as charge.refunded carrying the payment
-- intent; these columns let the webhook find the purchase it paid for.
--   client_packages.stripe_payment_intent: a full refund cancels the bundle
--     (credits_remaining 0) so the client cannot keep booking on money that
--     was returned. Owner-sold / legacy rows have NULL here.
--   gift_cards.refunded_cents: cumulative cents refunded so far, so a
--     repeated charge.refunded (Stripe retries, a second partial refund)
--     only takes the NEW delta off the card's balance; a full refund voids it.
ALTER TABLE client_packages ADD COLUMN IF NOT EXISTS stripe_payment_intent TEXT;
CREATE INDEX IF NOT EXISTS idx_client_packages_payment_intent
  ON client_packages(workspace_id, stripe_payment_intent) WHERE stripe_payment_intent IS NOT NULL;
ALTER TABLE gift_cards ADD COLUMN IF NOT EXISTS refunded_cents INT NOT NULL DEFAULT 0;

-- ─── pg_trgm GIN search indexes ──────────────────────────────────────
-- /api/search runs LOWER(col) LIKE '%q%' against ~8 entity tables. At
-- low scale these are sequential scans on a few thousand rows each —
-- fast. At 1M+ users with 50M+ rows per table, sequential scans become
-- multi-second queries that saturate DB CPU on every Cmd+K hit.
--
-- pg_trgm builds a trigram index that supports LIKE / ILIKE / %-prefix
-- patterns natively via the gin_trgm_ops operator class. The planner
-- picks it for any LIKE with at least 2 non-wildcard characters in the
-- pattern, which covers every realistic search query.
--
-- We index the hot, small-text columns only (names, numbers,
-- titles) — NOT the free-text columns (notes, last_message_preview,
-- intake answers) which would cost significant disk for marginal
-- benefit. The search still falls back to seq-scan on those, which is
-- fine since they're usually narrowed by the GIN-indexed columns in
-- the same OR clause.
--
-- Each CREATE INDEX IF NOT EXISTS ... USING gin (... gin_trgm_ops) is
-- additive — running it twice is a no-op, no risk to existing data.
-- (pg_trgm is already enabled higher up; a second CREATE EXTENSION here
-- would be a byte-identical statement, which collides in the migration
-- ledger's batched ON CONFLICT upsert — so it's intentionally omitted.)
--
-- The first four are LOWER() variants of raw-column trgm indexes created
-- earlier in this file — they need their own *_lower_trgm names, because
-- reusing the raw-column index names meant IF NOT EXISTS silently no-oped
-- and the LOWER() indexes /api/search actually matches on never existed.

CREATE INDEX IF NOT EXISTS idx_clients_name_lower_trgm
  ON clients USING gin (LOWER(name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_clients_email_lower_trgm
  ON clients USING gin (LOWER(email) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_services_name_lower_trgm
  ON services USING gin (LOWER(name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_invoices_number_lower_trgm
  ON invoices USING gin (LOWER(number) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_invoices_client_name_trgm
  ON invoices USING gin (LOWER(client_name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_quotes_number_trgm
  ON quotes USING gin (LOWER(number) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_quotes_client_name_trgm
  ON quotes USING gin (LOWER(client_name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_bookings_client_name_trgm
  ON bookings USING gin (LOWER(client_name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_documents_name_trgm
  ON documents USING gin (LOWER(name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_tasks_title_trgm
  ON tasks USING gin (LOWER(title) gin_trgm_ops);

-- ─── Complimentary access (comp invites) ────────────────────────────────
-- Owner-granted free access that bypasses the paywall WITHOUT Stripe: no
-- card, no $0 subscription polluting MRR, revocable in one click. A
-- workspace is comped while comp_until is in the future (year 9999 =
-- permanent). isWorkspaceActive() checks it before any subscription state.
-- comp_invites is the admin-managed email allowlist: claimed at signup by
-- matching email, or immediately when the email already has an account.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS comp_until TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS comp_note TEXT;

CREATE TABLE IF NOT EXISTS comp_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  note TEXT,
  comp_months INTEGER,            -- NULL = permanent
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ,
  claimed_workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_comp_invites_email ON comp_invites (LOWER(email));

-- ── Programs: sellable courses / coaching programs / paid communities ──
-- Content is soft-deleted (deleted_at) and enrollments live in their own
-- table, so editing or removing content never touches a member's access
-- or subscription. Deleting a program archives it (no new sales; existing
-- members keep access until their subscription ends or is revoked).
CREATE TABLE IF NOT EXISTS programs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  cover_url TEXT,
  price_cents INT NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  billing TEXT NOT NULL DEFAULT 'one_time' CHECK (billing IN ('one_time', 'month', 'year')),
  community_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_programs_workspace ON programs(workspace_id, status);

CREATE TABLE IF NOT EXISTS program_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('pdf', 'post', 'video')),
  title TEXT NOT NULL,
  body TEXT,
  file_url TEXT,
  file_name TEXT,
  youtube_id TEXT,
  position INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_program_items_program ON program_items(program_id, position);

CREATE TABLE IF NOT EXISTS program_enrollments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'purchase', 'subscription')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'cancelled')),
  price_cents INT NOT NULL DEFAULT 0,
  billing TEXT NOT NULL DEFAULT 'one_time',
  stripe_subscription_id TEXT,
  stripe_session_id TEXT,
  current_period_end TIMESTAMPTZ,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cancelled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_enrollments_sub ON program_enrollments(stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_enrollments_session ON program_enrollments(stripe_session_id) WHERE stripe_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_program_enrollments_client ON program_enrollments(client_id, status);
CREATE INDEX IF NOT EXISTS idx_program_enrollments_program ON program_enrollments(program_id, status);

CREATE TABLE IF NOT EXISTS program_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  parent_id UUID REFERENCES program_posts(id) ON DELETE CASCADE,
  author_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  author_client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  is_owner BOOLEAN NOT NULL DEFAULT FALSE,
  kind TEXT NOT NULL DEFAULT 'post' CHECK (kind IN ('post', 'win', 'question')),
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_program_posts_program ON program_posts(program_id, created_at DESC);

-- Access window for one-time programs (NULL = forever). Subscriptions end
-- when Stripe says so; one-time access ends access_days after purchase.
ALTER TABLE programs ADD COLUMN IF NOT EXISTS access_days INT CHECK (access_days IS NULL OR access_days > 0);
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_program_enrollments_expiry ON program_enrollments(expires_at) WHERE status = 'active' AND expires_at IS NOT NULL;
-- Subscription programs: the member turned auto-renew off (Stripe
-- cancel_at_period_end) but keeps access until current_period_end. Lets the
-- portal say "Access until <date>" instead of "Renews <date>" and hides the
-- Cancel button once it has been used.
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE;
-- One-time purchases: the PaymentIntent behind the Checkout session, so a
-- refund issued from the Stripe Dashboard (charge.refunded) can find and
-- close the matching enrollment.
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS stripe_payment_intent TEXT;
CREATE INDEX IF NOT EXISTS idx_program_enrollments_pi ON program_enrollments(stripe_payment_intent) WHERE stripe_payment_intent IS NOT NULL;

-- ─── Owner↔client messaging moderation (App Review: report + block) ──
-- contact_blocks: either side can switch messaging off with the other.
--   owner_blocks_client     the business blocked this client
--   client_blocks_business  the client blocked this business
-- A block in EITHER direction stops sends both ways (api/_lib/moderation.js).
CREATE TABLE IF NOT EXISTS contact_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('owner_blocks_client', 'client_blocks_business')),
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_contact_blocks_pair
  ON contact_blocks(workspace_id, client_id, direction);
CREATE INDEX IF NOT EXISTS idx_contact_blocks_client ON contact_blocks(client_id);

-- abuse_reports: anything a person flags for the operator to review
-- (Admin → Reports). client_id is NULL when a client reports a business;
-- the reporter is then identified by reporter_user_id + workspace_id.
CREATE TABLE IF NOT EXISTS abuse_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  reporter_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reporter_role TEXT NOT NULL CHECK (reporter_role IN ('owner', 'client')),
  target_type TEXT NOT NULL CHECK (target_type IN ('client', 'business', 'message', 'group_message', 'review')),
  target_id UUID,
  reason TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'dismissed')),
  resolution_note TEXT,
  resolved_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_abuse_reports_status ON abuse_reports(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_abuse_reports_workspace ON abuse_reports(workspace_id);

-- ─── Operator alerting (api/cron/ops-alerts.js) ──────────────────────
-- webhook_failures: one row per webhook delivery we could not handle
-- (signature rejected, or the handler threw). Written best-effort from
-- the webhook catch blocks via api/_lib/webhookFailures.js; read by the
-- hourly ops-alerts cron. Pruned by db-prune after 30 days.
CREATE TABLE IF NOT EXISTS webhook_failures (
  id BIGSERIAL PRIMARY KEY,
  source TEXT NOT NULL,
  event_type TEXT,
  message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_webhook_failures_created ON webhook_failures(created_at DESC);

-- ops_alert_state: one row per alert condition the ops-alerts cron knows
-- about. active flips on when the condition starts (one email), stays on
-- while it persists (re-notified at most every 6 hours), and flips off
-- when it clears (one "Resolved" email). The operator never gets the same
-- condition emailed every hour.
-- cron_schedule_seen: when the ops-alerts cron first saw each scheduled
-- job with its CURRENT schedule. A job is only judged once it has had a
-- full window to run since it was added or rescheduled, so a brand-new
-- daily job (or one moved from daily to hourly) never raises a false
-- "overdue" before its first chance to run.
CREATE TABLE IF NOT EXISTS cron_schedule_seen (
  name TEXT PRIMARY KEY,
  schedule TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ops_alert_state (
  key TEXT PRIMARY KEY,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  first_seen_at TIMESTAMPTZ,
  last_notified_at TIMESTAMPTZ,
  last_title TEXT,
  last_detail TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Weekly recap inputs ──────────────────────────────────────────────
-- bookings.source: who created the booking. 'client' is set by the public
-- booking page and the package self-book path; owner- and Ivy-made rows
-- leave it NULL. The weekly recap counts source = 'client' as "bookings
-- taken through your booking page", so pre-existing rows (NULL) are never
-- counted as client bookings.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS source TEXT;
CREATE INDEX IF NOT EXISTS idx_bookings_workspace_source_created
  ON bookings(workspace_id, created_at DESC) WHERE source = 'client';

-- ivy_actions: one row per WRITE tool Ivy actually ran to completion
-- (confirmed where a confirmation is required, no error returned). Read
-- tools and memory are not recorded. The weekly recap and the dashboard
-- "This week" card count these so "Ivy drafted 3 invoices" is backed by
-- rows, never estimated. kind buckets the tool: invoice, message, booking,
-- document, other.
CREATE TABLE IF NOT EXISTS ivy_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ivy_actions_workspace_created
  ON ivy_actions(workspace_id, created_at DESC);

-- ─── Gift cards on invoices ───────────────────────────────────────────
-- A client can apply a gift card to a sent invoice from the public pay
-- page. invoices.gift_card_credit_cents (above) holds what came off the
-- card; these columns point back at the card for the owner's drawer and
-- the invoice document ("code ending 1234"), and track how much of that
-- credit has been handed back when the invoice is voided or refunded, so
-- a void followed by a refund (or a retried request) never restores twice.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gift_card_id UUID REFERENCES gift_cards(id) ON DELETE SET NULL;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gift_card_code_last4 TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gift_card_credit_restored_cents INT NOT NULL DEFAULT 0;

-- ─── In-app refunds for purchases without an invoice row ──────────────
-- Programs (one-time purchases) and packages bought from the public page
-- are refunded from inside Ivy as well as from the payment dashboard.
-- refunded_cents is the CUMULATIVE amount sent back so far, the same
-- shape gift_cards.refunded_cents already has: the in-app path and the
-- charge.refunded webhook both compare against it, so whichever lands
-- second is a no-op instead of a second state change.
ALTER TABLE client_packages ADD COLUMN IF NOT EXISTS refunded_cents INT NOT NULL DEFAULT 0;
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS refunded_cents INT NOT NULL DEFAULT 0;
-- ── Helpers: a staff member who signs in to Ivy ──────────────────────
-- Ivy stays one owner per business. A helper (assistant, second shooter,
-- Saturday cover) is a staff_members row with a login attached: user_id
-- set + accepted_at stamped. Revoking clears user_id and stamps
-- revoked_at. Up to HELPER_SEATS (api/_lib/helpers.js) per workspace.
ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ;
ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
-- Who was revoked. Kept so the former helper's /api/me still lists the
-- business with status 'revoked' and their shell can say so plainly
-- instead of a bare 403. Cleared when they accept a fresh invite.
ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS revoked_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_staff_members_revoked_user
  ON staff_members(revoked_user_id) WHERE revoked_user_id IS NOT NULL;
-- Owner-granted helper permissions: { schedule, clients, messages } booleans,
-- all off by default (api/_lib/helpers.js PERMISSION_KEYS). Everything
-- money-related, Ivy, documents, website and settings has no toggle.
ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Signed, single-use, 7-day invite links. We store only the sha256 of the
-- raw token (same pattern as auth_tokens). A newer invite for the same
-- staff row cancels the earlier ones (cancelled_at).
CREATE TABLE IF NOT EXISTS helper_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  staff_member_id UUID NOT NULL REFERENCES staff_members(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_helper_invites_staff ON helper_invites(staff_member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_helper_invites_workspace ON helper_invites(workspace_id);

-- ─── Analytics scope: real customers only ──────────────────────────────
-- Admin analytics (api/admin/analytics.js, api/cron/refresh-admin-analytics.js)
-- read through these views so beta testers, comped accounts, super admins
-- and anyone flagged "test account" never skew signups, revenue, funnel
-- or platform-impact numbers. Keep the rule in ONE place: here.
-- Note: dropping or retyping a users/workspaces column that a view
-- selects needs the view recreated first (ADD COLUMN is fine).
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_tester BOOLEAN NOT NULL DEFAULT FALSE;
CREATE OR REPLACE VIEW admin_real_users AS
  SELECT u.* FROM users u
   WHERE u.deleted_at IS NULL
     AND NOT COALESCE(u.is_tester, FALSE)
     AND COALESCE(u.user_type, 'regular') NOT IN ('beta', 'sponsored', 'super_admin')
     AND NOT EXISTS (SELECT 1 FROM workspaces cw WHERE cw.owner_id = u.id AND cw.comp_until IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM comp_invites ci WHERE LOWER(ci.email) = LOWER(u.email));
CREATE OR REPLACE VIEW admin_real_workspaces AS
  SELECT w.* FROM workspaces w WHERE w.owner_id IN (SELECT id FROM admin_real_users);
CREATE OR REPLACE VIEW admin_real_bookings AS
  SELECT b.* FROM bookings b WHERE b.workspace_id IN (SELECT id FROM admin_real_workspaces);
CREATE OR REPLACE VIEW admin_real_invoices AS
  SELECT i.* FROM invoices i WHERE i.workspace_id IN (SELECT id FROM admin_real_workspaces);
CREATE OR REPLACE VIEW admin_real_clients AS
  SELECT c.* FROM clients c WHERE c.workspace_id IN (SELECT id FROM admin_real_workspaces);
CREATE OR REPLACE VIEW admin_real_workflows AS
  SELECT f.* FROM workflows f WHERE f.workspace_id IN (SELECT id FROM admin_real_workspaces);
CREATE OR REPLACE VIEW admin_real_ivy_sessions AS
  SELECT s.* FROM ivy_sessions s WHERE s.workspace_id IN (SELECT id FROM admin_real_workspaces);
CREATE OR REPLACE VIEW admin_real_reviews AS
  SELECT r.* FROM reviews r WHERE r.workspace_id IN (SELECT id FROM admin_real_workspaces);
CREATE OR REPLACE VIEW admin_real_workspace_profile AS
  SELECT p.* FROM workspace_profile p WHERE p.workspace_id IN (SELECT id FROM admin_real_workspaces);

-- ─── One custom domain per site ────────────────────────────────────────
-- A domain belongs to the site that VERIFIED it. Typing a domain into the
-- editor is only a claim: it used to lock every other business out (the
-- old index covered every row with a domain), so anyone could reserve a
-- domain they do not own. The index now covers verified rows only, and a
-- row becomes verified by publishing its own token in the domain's DNS
-- (api/website/verify-domain.js). Every site has a token from the start.
ALTER TABLE websites ADD COLUMN IF NOT EXISTS domain_verify_token TEXT DEFAULT replace(gen_random_uuid()::text, '-', '');
UPDATE websites SET domain_verify_token = replace(gen_random_uuid()::text, '-', '') WHERE domain_verify_token IS NULL;
DROP INDEX IF EXISTS idx_websites_custom_domain_unique;
-- Created only when no verified duplicates already exist, so an older
-- database with a clash keeps migrating (the app-level check still
-- applies) instead of failing to boot.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM websites WHERE custom_domain IS NOT NULL AND domain_status = 'verified'
    GROUP BY lower(custom_domain) HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_websites_verified_domain_unique
      ON websites (lower(custom_domain)) WHERE custom_domain IS NOT NULL AND domain_status = 'verified';
  END IF;
END $$;

-- Ivy's server-side approval queue. When the model calls an outbound or
-- irreversible tool (send, cancel, refund, publish, memory...), the tool
-- does NOT run: the call is parked here with its arguments and a plain-
-- English summary, and the owner approves it with a tap (POST
-- /api/ivy/approve). Only that endpoint executes the stored args, so a
-- model that is talked into "confirm: true" by text hidden in client data
-- still cannot send anything. Rows expire after 15 minutes; a declined row
-- is expired early. Rows go with their workspace (ON DELETE CASCADE).
CREATE TABLE IF NOT EXISTS ivy_pending_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id UUID,
  tool TEXT NOT NULL,
  args JSONB NOT NULL,
  summary TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  result JSONB
);
CREATE INDEX IF NOT EXISTS idx_ivy_pending_actions_workspace ON ivy_pending_actions(workspace_id, created_at DESC);

-- Short-lived per-business lock so helper invites are seat-checked one at a
-- time (api/_lib/helpers.js inviteHelper). Expires on its own.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS helper_invite_lock_until TIMESTAMPTZ;

-- ─── Revenue each business has collected through Ivy (admin view) ─────
-- One row per workspace, in the business's own money. Used by Admin →
-- Users (operator-only, see the Privacy Policy "Business totals"). Each
-- source is net of refunds, counts only money that actually changed hands
-- through Ivy, and never double-counts:
--   invoices          paid invoices, minus refunds and minus the part paid
--                     with a gift card (that money was counted when the
--                     card was sold). Same basis as the owner's Finance page.
--   store_orders      paid online-store orders.
--   programs          one-time program purchases. price_cents on a
--                     purchase is what the buyer actually paid in that
--                     checkout (after any coupon, including an optional
--                     add-on package bought in the same checkout).
--   packages          session packages bought online on their own. A
--                     package that came with a program purchase (included
--                     or add-on: bundle_session_id set) is already inside
--                     that program purchase, so it is left out here.
--   gift_cards        gift cards bought online.
--   booking_payments  booking deposits, tips and late / no-show fees charged.
-- Not included yet: renewals of memberships and subscription programs
-- (no per-payment record is kept for those). A program subscription in a
-- free trial has paid nothing and is never counted.
-- Program bundles (phase 3): the package granted with a program purchase
-- points back at that enrollment and at the checkout session (unique, so
-- a re-delivered webhook grants the credits once). It carries no
-- stripe_payment_intent / stripe_session_id of its own.
ALTER TABLE client_packages ADD COLUMN IF NOT EXISTS program_enrollment_id UUID REFERENCES program_enrollments(id) ON DELETE SET NULL;
ALTER TABLE client_packages ADD COLUMN IF NOT EXISTS bundle_session_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_client_packages_bundle_session ON client_packages(bundle_session_id) WHERE bundle_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_client_packages_enrollment ON client_packages(program_enrollment_id) WHERE program_enrollment_id IS NOT NULL;
CREATE OR REPLACE VIEW workspace_revenue AS
  SELECT w.id AS workspace_id,
         COALESCE(inv.amt, 0)::numeric(14,2) AS invoices,
         COALESCE(ord.amt, 0)::numeric(14,2) AS store_orders,
         COALESCE(prog.amt, 0)::numeric(14,2) AS programs,
         COALESCE(pkg.amt, 0)::numeric(14,2) AS packages,
         COALESCE(gc.amt, 0)::numeric(14,2) AS gift_cards,
         COALESCE(bk.amt, 0)::numeric(14,2) AS booking_payments,
         (COALESCE(inv.amt, 0) + COALESCE(ord.amt, 0) + COALESCE(prog.amt, 0)
          + COALESCE(pkg.amt, 0) + COALESCE(gc.amt, 0) + COALESCE(bk.amt, 0))::numeric(14,2) AS total,
         COALESCE(inv.currencies, 0) AS invoice_currencies
    FROM workspaces w
    LEFT JOIN (
      SELECT workspace_id,
             SUM(GREATEST(total - COALESCE(refunded_amount, 0) - COALESCE(gift_card_credit_cents, 0) / 100.0, 0)) AS amt,
             COUNT(DISTINCT currency)::int AS currencies
        FROM invoices WHERE status = 'paid' GROUP BY workspace_id
    ) inv ON inv.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(total) AS amt FROM orders WHERE status = 'paid' GROUP BY workspace_id
    ) ord ON ord.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(GREATEST(price_cents - COALESCE(refunded_cents, 0), 0)) / 100.0 AS amt
        FROM program_enrollments WHERE source = 'purchase' GROUP BY workspace_id
    ) prog ON prog.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(GREATEST(price - COALESCE(refunded_cents, 0) / 100.0, 0)) AS amt
        FROM client_packages
       WHERE (stripe_payment_intent IS NOT NULL OR stripe_session_id IS NOT NULL)
         AND bundle_session_id IS NULL AND program_enrollment_id IS NULL
       GROUP BY workspace_id
    ) pkg ON pkg.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(GREATEST(original_amount_cents - COALESCE(refunded_cents, 0), 0)) / 100.0 AS amt
        FROM gift_cards WHERE stripe_payment_intent IS NOT NULL GROUP BY workspace_id
    ) gc ON gc.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id,
             SUM(CASE WHEN deposit_paid_at IS NOT NULL THEN deposit_paid ELSE 0 END
               + CASE WHEN tip_charged_at IS NOT NULL THEN tip_amount ELSE 0 END
               + CASE WHEN fee_charged_at IS NOT NULL THEN fee_charged_amount ELSE 0 END) AS amt
        FROM bookings GROUP BY workspace_id
    ) bk ON bk.workspace_id = w.id;

-- ── Programs as courses (phase 1): modules, richer lessons, progress, drip ──
-- program_modules group lessons into sections / weeks. unlock_after_days
-- drips a module: it opens N days after the member's anchor date
-- (dripAnchorFor in api/_lib/programCourse.js; the enrollment's
-- granted_at today). NULL or 0 = open from the start.
CREATE TABLE IF NOT EXISTS program_modules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  position INT NOT NULL DEFAULT 0,
  unlock_after_days INT CHECK (unlock_after_days IS NULL OR (unlock_after_days >= 0 AND unlock_after_days <= 3650)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_program_modules_program ON program_modules(program_id, position) WHERE deleted_at IS NULL;
-- Lessons: optional module (NULL = top level, so older programs keep
-- working), video links from YouTube / Vimeo / Loom or an uploaded file,
-- audio lessons, an image gallery, downloadable attachments, and a
-- free-preview flag for the public sales page.
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS module_id UUID REFERENCES program_modules(id) ON DELETE SET NULL;
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS video_provider TEXT;
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS video_ref TEXT;
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS media_url TEXT;
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS media_name TEXT;
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS images JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE program_items ADD COLUMN IF NOT EXISTS is_preview BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE program_items DROP CONSTRAINT IF EXISTS program_items_type_check;
ALTER TABLE program_items ADD CONSTRAINT program_items_type_check CHECK (type IN ('pdf', 'post', 'video', 'audio')) NOT VALID;
CREATE INDEX IF NOT EXISTS idx_program_items_module ON program_items(module_id) WHERE module_id IS NOT NULL;
-- Lesson completions: one row per member per lesson. completed_at lets a
-- later phase count completions per member per day (streaks, points).
CREATE TABLE IF NOT EXISTS program_progress (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  enrollment_id UUID REFERENCES program_enrollments(id) ON DELETE SET NULL,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES program_items(id) ON DELETE CASCADE,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_progress_client_item ON program_progress(client_id, item_id);
CREATE INDEX IF NOT EXISTS idx_program_progress_program ON program_progress(program_id, client_id);
CREATE INDEX IF NOT EXISTS idx_program_progress_day ON program_progress(workspace_id, client_id, completed_at);
-- One row per program email / push actually sent to a member, so a re-run
-- of the drip cron (or a double click on "Notify members") never sends the
-- same news twice. dedupe_key: '<kind>:<ref id>:<client id>'.
CREATE TABLE IF NOT EXISTS program_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref_id UUID,
  dedupe_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_notifications_key ON program_notifications(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_program_notifications_program ON program_notifications(program_id, created_at DESC);

-- ─── Programs phase 2: community + live sessions ──────────────────────
-- Feed upgrades on program_posts. item_id set = a comment under a lesson
-- (never part of the main feed, which always filters item_id IS NULL).
-- images: up to 6 server-checked https Blob URLs. mentions: [{key,name}]
-- where key is 'owner' or a clients.id of an active member.
ALTER TABLE program_posts ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES program_items(id) ON DELETE CASCADE;
ALTER TABLE program_posts ADD COLUMN IF NOT EXISTS images JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE program_posts ADD COLUMN IF NOT EXISTS mentions JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE program_posts ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;
ALTER TABLE program_posts ADD COLUMN IF NOT EXISTS is_announcement BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE program_posts ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_program_posts_feed ON program_posts(program_id, created_at DESC, id DESC) WHERE item_id IS NULL AND parent_id IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_program_posts_item ON program_posts(item_id, created_at) WHERE item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_program_posts_parent ON program_posts(parent_id) WHERE parent_id IS NOT NULL;
-- Points later count posts per member per day off created_at.
CREATE INDEX IF NOT EXISTS idx_program_posts_author_day ON program_posts(program_id, author_client_id, created_at);

-- The owner can switch the member directory off per program.
ALTER TABLE programs ADD COLUMN IF NOT EXISTS directory_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- Reactions: one row per (post, person, emoji). Toggled on and off.
CREATE TABLE IF NOT EXISTS program_post_reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES program_posts(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  emoji TEXT NOT NULL CHECK (emoji IN ('heart', 'clap', 'fire', 'laugh', '100')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_post_reactions ON program_post_reactions(post_id, user_id, emoji);
CREATE INDEX IF NOT EXISTS idx_program_post_reactions_program ON program_post_reactions(program_id, created_at);

-- A person's community profile PER BUSINESS (the owner too): display
-- name, short bio, avatar, and whether they appear in the directory.
CREATE TABLE IF NOT EXISTS program_member_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT,
  bio TEXT CHECK (bio IS NULL OR char_length(bio) <= 280),
  avatar_url TEXT,
  hide_from_directory BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_member_profiles ON program_member_profiles(workspace_id, user_id);

-- Members the owner muted in one program: they can read, not post.
CREATE TABLE IF NOT EXISTS program_member_mutes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_member_mutes ON program_member_mutes(program_id, client_id);

-- Live sessions. video_url is minted (or pasted) for 'video'; members
-- only receive it from 15 minutes before the start until the end.
CREATE TABLE IF NOT EXISTS program_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  starts_at TIMESTAMPTZ NOT NULL,
  duration_min INT NOT NULL DEFAULT 60 CHECK (duration_min > 0 AND duration_min <= 1440),
  location_type TEXT NOT NULL DEFAULT 'video' CHECK (location_type IN ('video', 'in_person', 'link')),
  video_url TEXT,
  location_text TEXT,
  external_url TEXT,
  recording_url TEXT,
  remind_everyone BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Repair: a preview build of an unfinished merge once created this table
-- with the course-module columns (position, unlock_after_days, deleted_at)
-- instead of the session columns. CREATE TABLE IF NOT EXISTS cannot fix an
-- existing table, so reshape it here. That shape has no starts_at, so no
-- session could ever have been saved in it; nothing is lost.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'program_events' AND column_name = 'unlock_after_days')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'program_events' AND column_name = 'starts_at') THEN
    ALTER TABLE program_events ADD COLUMN starts_at TIMESTAMPTZ;
    ALTER TABLE program_events ADD COLUMN duration_min INT NOT NULL DEFAULT 60 CHECK (duration_min > 0 AND duration_min <= 1440);
    ALTER TABLE program_events ADD COLUMN location_type TEXT NOT NULL DEFAULT 'video' CHECK (location_type IN ('video', 'in_person', 'link'));
    ALTER TABLE program_events ADD COLUMN video_url TEXT;
    ALTER TABLE program_events ADD COLUMN location_text TEXT;
    ALTER TABLE program_events ADD COLUMN external_url TEXT;
    ALTER TABLE program_events ADD COLUMN recording_url TEXT;
    ALTER TABLE program_events ADD COLUMN remind_everyone BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE program_events ADD COLUMN cancelled_at TIMESTAMPTZ;
    DELETE FROM program_events WHERE starts_at IS NULL;
    ALTER TABLE program_events ALTER COLUMN starts_at SET NOT NULL;
    ALTER TABLE program_events DROP COLUMN IF EXISTS position;
    ALTER TABLE program_events DROP COLUMN IF EXISTS unlock_after_days;
    ALTER TABLE program_events DROP COLUMN IF EXISTS deleted_at;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_program_events_program ON program_events(program_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_program_events_workspace ON program_events(workspace_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_program_events_upcoming ON program_events(starts_at) WHERE cancelled_at IS NULL;

-- RSVPs (and, later, attendance for points: attended_at).
CREATE TABLE IF NOT EXISTS program_event_rsvps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES program_events(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('going', 'not_going')),
  attended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_event_rsvps ON program_event_rsvps(event_id, client_id);

-- One row per (what happened, to whom). The unique key is what makes every
-- community and live-session notification fire once; email_sent_at lets
-- reply emails batch to one per thread per hour (api/cron/program-events.js
-- flushes what was held back).
CREATE TABLE IF NOT EXISTS program_community_notices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref_id UUID NOT NULL,
  thread_id UUID,
  recipient_key TEXT NOT NULL,
  recipient_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  recipient_client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  email_sent_at TIMESTAMPTZ,
  email_done BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_community_notices ON program_community_notices(kind, ref_id, recipient_key);
CREATE INDEX IF NOT EXISTS idx_program_community_notices_pending ON program_community_notices(created_at) WHERE email_done = FALSE;
CREATE INDEX IF NOT EXISTS idx_program_community_notices_thread ON program_community_notices(recipient_key, thread_id, email_sent_at);

-- Reports on community posts reuse the operator queue (abuse_reports).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'abuse_reports_target_type_check'
              AND pg_get_constraintdef(oid) NOT LIKE '%program_post%') THEN
    ALTER TABLE abuse_reports DROP CONSTRAINT abuse_reports_target_type_check;
    ALTER TABLE abuse_reports ADD CONSTRAINT abuse_reports_target_type_check
      CHECK (target_type IN ('client', 'business', 'message', 'group_message', 'review', 'program_post'));
  END IF;
END $$;

-- ─── Programs phase 3: points, streaks, check-ins, cohorts, trials, coupons, bundles ──
-- Leaderboard switch: ON for programs created from now on, OFF for the
-- programs that already exist (ADD COLUMN fills existing rows with FALSE,
-- then the default flips to TRUE for new rows) so nobody is surprised.
ALTER TABLE programs ADD COLUMN IF NOT EXISTS leaderboard_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE programs ALTER COLUMN leaderboard_enabled SET DEFAULT TRUE;
-- Streaks count days (daily) or weeks (weekly, for weekly check-in programs).
ALTER TABLE programs ADD COLUMN IF NOT EXISTS streak_mode TEXT NOT NULL DEFAULT 'daily' CHECK (streak_mode IN ('daily', 'weekly'));
-- 'evergreen' drips from each member's join date; 'cohort' from the start
-- date of the member's cohort (dripAnchorFor in api/_lib/programCourse.js).
ALTER TABLE programs ADD COLUMN IF NOT EXISTS delivery TEXT NOT NULL DEFAULT 'evergreen' CHECK (delivery IN ('evergreen', 'cohort'));
-- Free trial for subscription programs (Checkout subscription_data[trial_period_days]).
ALTER TABLE programs ADD COLUMN IF NOT EXISTS trial_days INT CHECK (trial_days IS NULL OR (trial_days >= 1 AND trial_days <= 30));
-- One package of sessions attached to a one-time program: 'included'
-- (buying the program grants the credits) or 'addon' (an optional second
-- line item on the same checkout).
ALTER TABLE programs ADD COLUMN IF NOT EXISTS bundle_package_id UUID REFERENCES packages(id) ON DELETE SET NULL;
ALTER TABLE programs ADD COLUMN IF NOT EXISTS bundle_mode TEXT CHECK (bundle_mode IS NULL OR bundle_mode IN ('included', 'addon'));
-- Cohort programs: a module the owner opens before the cohort starts (welcome / module 0).
ALTER TABLE program_modules ADD COLUMN IF NOT EXISTS available_before_start BOOLEAN NOT NULL DEFAULT FALSE;
-- A member can keep earning points without being listed on the leaderboard (per business).
ALTER TABLE program_member_profiles ADD COLUMN IF NOT EXISTS hide_from_leaderboard BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_program_event_rsvps_program ON program_event_rsvps(program_id, client_id);

-- Cohorts: a group that starts together. starts_at is midnight of
-- start_date in the business's timezone, computed when the cohort is saved.
-- Enrollment closes at the end of enrollment_closes_on (or of start_date
-- when that is blank) or when capacity is reached.
CREATE TABLE IF NOT EXISTS program_cohorts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_date DATE NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  enrollment_closes_on DATE,
  capacity INT CHECK (capacity IS NULL OR (capacity > 0 AND capacity <= 100000)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_program_cohorts_program ON program_cohorts(program_id, starts_at) WHERE deleted_at IS NULL;
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS cohort_id UUID REFERENCES program_cohorts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_program_enrollments_cohort ON program_enrollments(cohort_id) WHERE cohort_id IS NOT NULL;

-- Coupons: per program (program_id) or every program of the business
-- (program_id NULL). Mirrored as a coupon on the business's own connected
-- payment account (stripe_coupon_id + the account it lives on) so the
-- owner's dashboard shows the same discount; the code itself is checked
-- server-side and the coupon passed as discounts[0][coupon] on Checkout.
CREATE TABLE IF NOT EXISTS program_coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  program_id UUID REFERENCES programs(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('percent', 'amount')),
  percent_off INT CHECK (percent_off IS NULL OR (percent_off >= 1 AND percent_off <= 100)),
  amount_off_cents INT CHECK (amount_off_cents IS NULL OR amount_off_cents > 0),
  currency TEXT,
  duration TEXT NOT NULL DEFAULT 'once' CHECK (duration IN ('once', 'forever')),
  expires_at TIMESTAMPTZ,
  max_redemptions INT CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  stripe_coupon_id TEXT,
  stripe_account TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_coupons_code ON program_coupons(workspace_id, code) WHERE active;
CREATE INDEX IF NOT EXISTS idx_program_coupons_program ON program_coupons(program_id);
-- One row per paid checkout (or subscription) that used a coupon. ref is
-- the Checkout session id (one-time) or the subscription id, unique per
-- coupon, so a re-delivered webhook counts once.
CREATE TABLE IF NOT EXISTS program_coupon_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  coupon_id UUID NOT NULL REFERENCES program_coupons(id) ON DELETE CASCADE,
  program_id UUID REFERENCES programs(id) ON DELETE SET NULL,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  ref TEXT NOT NULL,
  discount_cents INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_coupon_redemptions_ref ON program_coupon_redemptions(coupon_id, ref);
-- A place held while a checkout is open (api/_lib/programHolds.js): one
-- seat of a cohort with a seat limit (kind 'cohort', limit_id = the
-- cohort) or one use of a code with a use limit (kind 'coupon', limit_id =
-- the code). Counts as taken for everyone else until it runs out or the
-- payment lands.
CREATE TABLE IF NOT EXISTS program_checkout_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('cohort','coupon')),
  limit_id UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_program_checkout_holds_limit ON program_checkout_holds(kind, limit_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_program_checkout_holds_client ON program_checkout_holds(client_id);
-- Who is holding: a short hash of the network address the checkout was
-- opened from, so one address cannot hold every place of a program by
-- typing a different email each time (api/_lib/programHolds.js).
ALTER TABLE program_checkout_holds ADD COLUMN IF NOT EXISTS holder_key TEXT;
-- What the buyer used: the coupon, how much it took off, and whether a
-- subscription is still in its free trial (a trial has paid nothing).
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS coupon_id UUID REFERENCES program_coupons(id) ON DELETE SET NULL;
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS discount_cents INT NOT NULL DEFAULT 0;
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS trialing BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE program_enrollments ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ;
-- One free trial per person per program, keyed by lower-cased email.
CREATE TABLE IF NOT EXISTS program_trials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  stripe_subscription_id TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_trials ON program_trials(program_id, email);

-- Check-ins: owner-built forms (up to 10 questions) a member fills in once
-- per period (daily, weekly on a weekday, or once). Answers are private to
-- the member and the owner. period_key: local date for daily, the local
-- date the week starts for weekly, 'once' for a one-off.
CREATE TABLE IF NOT EXISTS program_checkin_forms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('daily', 'weekly', 'once')),
  weekday INT CHECK (weekday IS NULL OR (weekday >= 0 AND weekday <= 6)),
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  remind BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  archived_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_program_checkin_forms_program ON program_checkin_forms(program_id) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS program_checkin_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id UUID NOT NULL REFERENCES program_checkin_forms(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period_key TEXT NOT NULL,
  answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  replies JSONB NOT NULL DEFAULT '[]'::jsonb,
  replies_seen_at TIMESTAMPTZ,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_checkin_responses_period ON program_checkin_responses(form_id, client_id, period_key);
CREATE INDEX IF NOT EXISTS idx_program_checkin_responses_program ON program_checkin_responses(program_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_program_checkin_responses_client ON program_checkin_responses(program_id, client_id, submitted_at);

-- Badges a member earned in a program: kept once earned (unique), with
-- seen_at so the app celebrates each one exactly once. Points themselves
-- are computed from the activity rows (progress, posts, reactions, RSVPs,
-- check-ins), never stored twice.
CREATE TABLE IF NOT EXISTS program_badges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  program_id UUID NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  badge TEXT NOT NULL,
  earned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  seen_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_program_badges ON program_badges(program_id, client_id, badge);

-- Client email opt-outs from a business (unsubscribe link, one-click
-- header, or the client portal switches). History for the owner's client
-- drawer AND part of enforcement: an active row (cleared_at NULL) mutes
-- that type (or 'all') for that business + address even when no clients
-- row exists yet. Only the client can clear it, by resubscribing in their
-- portal. notice_key claims the one owner email per client per day.
CREATE TABLE IF NOT EXISTS client_email_optouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
  email TEXT,
  type TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('link', 'one_click', 'portal', 'owner')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cleared_at TIMESTAMPTZ,
  notice_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_client_email_optouts_addr ON client_email_optouts(workspace_id, email) WHERE cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_client_email_optouts_client ON client_email_optouts(client_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_client_email_optouts_notice ON client_email_optouts(workspace_id, notice_key) WHERE notice_key IS NOT NULL;

-- A client who texted STOP. Only the client can lift it (texting START or
-- their own portal setting); the owner's consent switch cannot.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS sms_stopped_at TIMESTAMPTZ;
-- Whether this record had agreed to texts at the moment its number texted
-- STOP. STOP blocks every record with the number; START afterwards gives
-- texting back only to the records that had it (api/_lib/sms.js), so a
-- business that never asked is not opted in by somebody else's STOP and
-- START. NULL = not stopped, or stopped before this column existed (then
-- START restores it, as it always did).
ALTER TABLE clients ADD COLUMN IF NOT EXISTS sms_stop_had_consent BOOLEAN;

-- 2-step verification by email. mfa_email_enabled_at set = sign-in asks for
-- a 6-digit code sent to the account's verified email (alongside, or instead
-- of, the authenticator app in totp_enrolled_at). Codes are stored only as an
-- HMAC, live 10 minutes, and burn after 5 wrong tries.
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_email_enabled_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS mfa_email_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('login', 'setup')),
  code_hash TEXT NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mfa_email_codes_user ON mfa_email_codes(user_id, created_at DESC);
-- The switch: moving into Ivy from another app.
-- bookings.import_uid: where an imported booking came from, so the same
-- calendar file or Google event is never imported twice. 'ics:<sha256 of
-- the event uid>' for a calendar file, 'google:<event id>' for a Google
-- Calendar event (whose id is also kept in google_event_id so the sync does
-- not push a second copy). Unique per business.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS import_uid TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_bookings_workspace_import_uid
  ON bookings(workspace_id, import_uid) WHERE import_uid IS NOT NULL;
-- clients.move_announced_at: when the owner's "I have a new booking link"
-- email went to this client. Set once; a client is never sent it twice.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS move_announced_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_clients_workspace_move_announced
  ON clients(workspace_id, move_announced_at) WHERE move_announced_at IS NOT NULL;

-- Owner-only booking note. bookings.notes is client-facing (portal,
-- confirmation emails), so anything an owner's own records said (an
-- imported calendar event's title or description, Ivy's notes from a
-- screenshot) lives here instead. One-time move for imports made before
-- this column existed: private_notes IS NULL keeps it from re-running on
-- rows the owner has since edited.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS private_notes TEXT;
UPDATE bookings SET private_notes = notes, notes = NULL
 WHERE source = 'import' AND notes IS NOT NULL AND private_notes IS NULL
   AND created_at < TIMESTAMPTZ '2026-11-05 00:00:00+00';

-- Onboarding "About you": where the business is based and who referred
-- the owner. location_state is a two-letter US code (50 states, DC, PR)
-- or NULL; location_country is 'United States' for a US state, otherwise
-- the country the owner picked or typed. referral_name is the optional
-- "Who referred you?" text shown when "Friend / referral" is picked.
-- Separate from the ?ref= signup code (affiliate_uses / referrals).
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS location_state   TEXT;
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS location_country TEXT;
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS referral_name    TEXT;
-- p.* is expanded when a view is created, so refresh the admin view to
-- pick up the columns above (new columns append at the end, which
-- CREATE OR REPLACE VIEW allows).
CREATE OR REPLACE VIEW admin_real_workspace_profile AS
  SELECT p.* FROM workspace_profile p WHERE p.workspace_id IN (SELECT id FROM admin_real_workspaces);

-- Ivy's per-turn action ledger: what her tools actually did in the turn this
-- reply belongs to ([{ tool, status: done|waiting|failed|skipped, ok,
-- summary, error?, warnings? }], see api/_lib/ivyLedger.js). Shown under the
-- reply and fed back to the model in later turns so Ivy can neither forget
-- nor deny what she did. NULL for turns with no actions (and older rows).
ALTER TABLE ivy_messages ADD COLUMN IF NOT EXISTS actions JSONB;

-- One workspace per owner. ensureWorkspace's comment always assumed a
-- unique constraint here, but there was only a plain index, so two parallel
-- first requests after signup could each create a workspace. The unique
-- index is created only when no owner already has two (those are listed in
-- Admin > Users with a "2 businesses" tag and resolved by hand first), so this
-- migration can never fail on existing data.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM workspaces GROUP BY owner_id HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_owner ON workspaces(owner_id);
  END IF;
END $$;

-- One account per email, whatever the capitals. users.email has always
-- been UNIQUE, but case-sensitively, so "Irene@x.com" and "irene@x.com"
-- could be two accounts. Every path now stores and looks up the trimmed,
-- lowercased address (normalizeAccountEmail in api/_lib/auth.js). First
-- lowercase what can be lowercased without colliding with another row,
-- then add the case-insensitive unique index, but only when no two rows
-- share an address any more (those are reported by the hourly ops alert
-- and merged by hand first), so this migration never fails on old data.
UPDATE users u SET email = LOWER(TRIM(u.email)), updated_at = NOW()
 WHERE u.email <> LOWER(TRIM(u.email))
   AND NOT EXISTS (
     SELECT 1 FROM users o
      WHERE o.id <> u.id AND LOWER(TRIM(o.email)) = LOWER(TRIM(u.email))
   );
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM users GROUP BY LOWER(email) HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower ON users (LOWER(email));
  END IF;
END $$;

-- One free trial per person. Keyed by a SHA-256 of the normalised email
-- (with the "+deleted-<id>" mangle from account deletion taken out), not by
-- workspace, because deleting an account and signing up again makes a brand
-- new workspace. No foreign keys: the row must outlive the account it came
-- from. Written when a trial starts or a plan first converts (Stripe, Apple,
-- or the no-card trial); read before checkout offers a trial. Backfilled
-- from every workspace that has already had a trial or a paid plan.
CREATE TABLE IF NOT EXISTS billing_trial_claims (
  email_hash   TEXT PRIMARY KEY,
  workspace_id UUID,
  source       TEXT NOT NULL,
  claimed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO billing_trial_claims (email_hash, workspace_id, source, claimed_at)
SELECT DISTINCT ON (k.email_hash) k.email_hash, k.workspace_id, 'backfill', k.claimed_at
  FROM (
    SELECT encode(sha256(convert_to(
             regexp_replace(LOWER(TRIM(u.email)), '[+]deleted-[0-9a-f-]+@', '@'), 'UTF8')), 'hex') AS email_hash,
           w.id AS workspace_id,
           COALESCE(w.trial_started_at, w.converted_at, w.created_at) AS claimed_at
      FROM workspaces w JOIN users u ON u.id = w.owner_id
     WHERE w.trial_started_at IS NOT NULL OR w.trial_ends_at IS NOT NULL OR w.converted_at IS NOT NULL
  ) k
 ORDER BY k.email_hash, k.claimed_at ASC
ON CONFLICT (email_hash) DO NOTHING;

-- Possible double billing caught by the billing webhooks: a second live
-- Stripe subscription for one workspace, or a Stripe plan running next to a
-- renewing Apple one. One row per extra subscription (kind + extra_ref is
-- unique, so a redelivered event cannot act twice). action: cancelled_unpaid
-- (it had taken no money, cancelled at once), cancel_at_period_end (it had
-- taken money: renewal turned off, a person decides on a refund), flagged
-- (could not be stopped automatically), already_ended. Open rows
-- (resolved_at IS NULL) are sent by the hourly ops alert.
CREATE TABLE IF NOT EXISTS billing_conflicts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  kept_ref     TEXT,
  extra_ref    TEXT NOT NULL,
  action       TEXT NOT NULL,
  detail       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_conflicts_extra ON billing_conflicts(kind, extra_ref);
CREATE INDEX IF NOT EXISTS idx_billing_conflicts_open ON billing_conflicts(created_at) WHERE resolved_at IS NULL;

-- The Ivy plan checkout session currently handed out for this workspace.
-- A second click, a second tab or a retry gets the same open session back
-- instead of a new one, and opening a different plan expires the old
-- session, so only one checkout per workspace can ever be completed.
-- billing_checkout_key is the offer it was made for (plan, trial, coupon).
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS billing_checkout_session_id TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS billing_checkout_key        TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS billing_checkout_url        TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS billing_checkout_at         TIMESTAMPTZ;

-- Admin user profile (Admin > Users > Manage). last_active_platform is
-- stamped next to last_active_at by requireUser ('web', or 'ios' /
-- 'android' from the app's X-Client-Platform header) so the operator can
-- see whether someone uses the iPhone app or the website.
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_platform TEXT;

-- Email consent (sign-up checkboxes). account_email_consent_at: when the
-- person ticked "I agree to receive emails from Ivy about my account and
-- the service" (NULL for accounts made before the box existed and for the
-- iPhone app 1.0.4, which does not send it: account emails still go out,
-- they are needed to run the account). marketing_consent_at: when they
-- opted in to tips, product news and offers (NULL = not opted in or
-- withdrawn); marketing_consent_source says where ('signup', 'helper_invite',
-- 'settings'); marketing_consent_withdrawn_at is the last withdrawal.
-- The full trail lives in legal_acceptances (grants at sign-up) and
-- audit_events (later changes).
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_email_consent_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent_source TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent_withdrawn_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_users_marketing_consent
  ON users(marketing_consent_at DESC) WHERE marketing_consent_at IS NOT NULL;

-- "Finish signing up" reminders (api/cron/signup-reminders.js): how many
-- of the three emails this person has had and when the last one went.
-- Each send is claimed by bumping the step under a guard, so two runs can
-- never send the same step twice.
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_reminder_step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_reminder_last_sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_users_signup_reminder_due
  ON users(created_at) WHERE signup_reminder_step < 3 AND deleted_at IS NULL;

-- Cancellation policy (owner-written, versioned). Every edit adds a new
-- version; old versions stay so each acceptance points at the exact words
-- the client saw. Rows are never edited or deleted (trigger below) except
-- when the whole workspace is deleted (ON DELETE CASCADE).
CREATE TABLE IF NOT EXISTS cancellation_policy_versions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  body         TEXT NOT NULL,
  body_sha256  TEXT NOT NULL,
  created_by   UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, version)
);

-- Per-workspace switches. require_acceptance is the "clients must accept
-- my cancellation policy when they book" switch (off by default).
-- refund_deposit_outside_window: when a client cancels before the
-- service's cancellation window, their deposit goes back automatically.
CREATE TABLE IF NOT EXISTS cancellation_policy_settings (
  workspace_id                  UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  require_acceptance            BOOLEAN NOT NULL DEFAULT FALSE,
  show_on_booking_page          BOOLEAN NOT NULL DEFAULT TRUE,
  show_in_site_footer           BOOLEAN NOT NULL DEFAULT FALSE,
  refund_deposit_outside_window BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Evidence that a client accepted the policy (for charge disputes). One
-- row per booking acceptance: the exact text and its hash, the fees in
-- effect, when, from where, and what name/email they typed. status is
-- 'accepted' or 'not_accepted_older_app' (an older app that cannot show
-- the checkbox booked while the switch was on). client_id / booking_id
-- carry no foreign key on purpose: the record must outlive a deleted
-- booking or client row.
CREATE TABLE IF NOT EXISTS cancellation_policy_acceptances (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id         UUID,
  booking_id        UUID,
  policy_version_id UUID REFERENCES cancellation_policy_versions(id),
  policy_version    INTEGER,
  policy_text       TEXT NOT NULL DEFAULT '',
  policy_sha256     TEXT,
  status            TEXT NOT NULL DEFAULT 'accepted',
  source            TEXT NOT NULL DEFAULT 'booking_page',
  accepted_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip                TEXT,
  user_agent        TEXT,
  name_entered      TEXT,
  email_entered     TEXT,
  terms             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cpa_client ON cancellation_policy_acceptances(workspace_id, client_id, accepted_at DESC);
CREATE INDEX IF NOT EXISTS idx_cpa_booking ON cancellation_policy_acceptances(workspace_id, booking_id);

-- "Send my policy to this client" links (owner-created bookings). Only the
-- sha256 of the token is stored.
CREATE TABLE IF NOT EXISTS cancellation_policy_requests (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id    UUID NOT NULL,
  booking_id   UUID,
  token_hash   TEXT NOT NULL UNIQUE,
  sent_to      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL,
  accepted_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cpr_booking ON cancellation_policy_requests(workspace_id, booking_id);

-- Policy versions and acceptances are append-only. The only delete allowed
-- is the cascade from deleting the workspace itself (the parent row is
-- already gone when the cascade runs).
CREATE OR REPLACE FUNCTION cancellation_policy_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'cancellation policy records are permanent and cannot be changed';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS cancellation_policy_versions_append_only ON cancellation_policy_versions;
CREATE TRIGGER cancellation_policy_versions_append_only
  BEFORE UPDATE OR DELETE ON cancellation_policy_versions
  FOR EACH ROW EXECUTE FUNCTION cancellation_policy_append_only();
DROP TRIGGER IF EXISTS cancellation_policy_acceptances_append_only ON cancellation_policy_acceptances;
CREATE TRIGGER cancellation_policy_acceptances_append_only
  BEFORE UPDATE OR DELETE ON cancellation_policy_acceptances
  FOR EACH ROW EXECUTE FUNCTION cancellation_policy_append_only();

-- Booking money bookkeeping for the cancellation policy
-- (api/_lib/bookingFees.js). fee_claimed_at / deposit_refund_claimed_at are
-- short-lived claims so a fee is charged, and a deposit refunded, at most
-- once even when two requests race. fee_from_deposit_amount: the part of a
-- late-cancel / no-show fee covered by the kept deposit (so the card is only
-- charged the rest). fee_invoice_id: the draft invoice made when the fee
-- could not be charged automatically. cancelled_by: 'client' | 'owner'.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_claimed_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_from_deposit_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_charge_error TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refunded_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_id TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_claimed_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_error TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled_by TEXT;
-- Deposit refunds need the owner's one-tap approval. A cancellation that
-- makes a deposit refundable under the policy opens a request:
-- status 'pending' -> 'approved' (refund ran) or 'kept' (owner kept it),
-- with who decided and when. Nothing is refunded while 'pending'.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_request_status TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_request_amount NUMERIC(12,2);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_request_reason TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_requested_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_decided_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_refund_decided_by UUID;
CREATE INDEX IF NOT EXISTS idx_bookings_deposit_review
  ON bookings(workspace_id, deposit_refund_requested_at) WHERE deposit_refund_request_status = 'pending';
-- Appointment reminders (api/_lib/reminderSettings.js).
-- calendar_settings.client_reminders: the business-wide default for client
--   reminders { enabled, minutes[], channels { email, sms, push } }.
--   NULL = never customised = on, 1 day / 8 hours / 1 hour before.
-- calendar_settings.owner_reminders: the owner's own reminders about their
--   appointments { enabled, minutes[], channels { email, push } }.
--   NULL = on, 1 day and 1 hour before. Never affects clients.
-- services.reminders_use_default: TRUE = follow the business default,
--   FALSE = use services.reminder_minutes. NULL (saved before this existed)
--   = follow the default only while reminder_minutes is still the old
--   built-in {10080,2880,1440,120}.
-- clients.reminder_settings: per-client override, NULL = business default,
--   { "mode": "off" } or { "mode": "custom", "minutes": [...] }.
-- bookings.push_sent / owner_reminders_sent: per-beat claim maps, same
--   shape as reminders_sent, for client push and the owner/helper beats.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS client_reminders JSONB;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS owner_reminders JSONB;
ALTER TABLE services ADD COLUMN IF NOT EXISTS reminders_use_default BOOLEAN;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS reminder_settings JSONB;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS push_sent JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS owner_reminders_sent JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Invoice clean-up (src/lib/invoiceRules.js). archived_at hides a paid,
-- refunded or void invoice from the owner's main Finance list. It is a
-- view setting only: the row, its payments and refunds stay, revenue
-- history never changes, and unarchiving puts it back. NULL = not archived.
-- recurring_invoice_id links an invoice to the recurring series that made
-- it, so the owner sees that voiding one invoice does not stop the series.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS recurring_invoice_id UUID REFERENCES recurring_invoices(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_ws_archived
  ON invoices(workspace_id, archived_at) WHERE archived_at IS NOT NULL;

-- Richer client record (api/_lib/clientDetails.js). Address in parts (the
-- one-line clients.address stays, rewritten from the parts, for older app
-- builds and the client portal), birthday as month + day with an optional
-- year, gender or pronouns, emergency contact, preferred contact method,
-- company or occupation, and the business's own custom fields
-- (custom_fields JSONB keyed by client_field_definitions.id). Owner data:
-- helpers without the clients permission and public pages never get it.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS address_street TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS address_city TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS address_region TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS address_postal_code TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS address_country TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS birth_month SMALLINT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS birth_day SMALLINT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS birth_year SMALLINT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS pronouns TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS occupation TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS preferred_contact TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS emergency_name TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS emergency_phone TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS emergency_relationship TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Fields an owner defines once for their business (Clients > Custom
-- fields). type: text | number | date | boolean (yes/no) | select
-- (dropdown, options = ["..."]). At most 25 per business (enforced in
-- api/clients/fields.js). Deleting one removes its values from every client.
CREATE TABLE IF NOT EXISTS client_field_definitions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  label        TEXT NOT NULL,
  type         TEXT NOT NULL CHECK (type IN ('text','number','date','boolean','select')),
  options      JSONB NOT NULL DEFAULT '[]'::jsonb,
  position     INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_client_field_defs_ws ON client_field_definitions(workspace_id, position);
CREATE UNIQUE INDEX IF NOT EXISTS uq_client_field_defs_label ON client_field_definitions(workspace_id, LOWER(label));
-- Packages: when a package session counts as used. 'booking' (default):
-- the session is used when the booking is made. 'completion': the
-- session is held when booked and counts as used once the visit is
-- marked complete (or a no-show); cancelling releases it. Each booking
-- records the mode it was made under, so switching the setting never
-- changes bookings that already exist (NULL = made before this setting
-- existed = 'booking').
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS package_use_on TEXT NOT NULL DEFAULT 'booking';
DO $$ BEGIN
  ALTER TABLE calendar_settings ADD CONSTRAINT calendar_settings_package_use_on_chk
    CHECK (package_use_on IN ('booking', 'completion'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS package_use_mode TEXT;
DO $$ BEGIN
  ALTER TABLE bookings ADD CONSTRAINT bookings_package_use_mode_chk
    CHECK (package_use_mode IS NULL OR package_use_mode IN ('booking', 'completion'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- E-sign: link expiry, consent, document fingerprints.
-- Every signing link (document_signers.sign_token_hash) now expires. The
-- trigger stamps token_expires_at = NOW() + 30 days whenever a new link
-- is minted (insert, send, next signer, resend, self-sign, portal link),
-- so every code path that mints a link gets an expiry without having to
-- remember to set one; a caller may still set its own expiry explicitly.
-- consent_at records when the signer agreed to sign electronically;
-- viewed_at when they first opened the link. source_pdf_sha256 is the
-- SHA-256 of the uploaded PDF (checked server side on upload) and
-- final_pdf_sha256 the SHA-256 of the signed copy; both appear on the
-- signing certificate / in the owner's view.
ALTER TABLE document_signers ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMPTZ;
ALTER TABLE document_signers ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;
ALTER TABLE document_signers ADD COLUMN IF NOT EXISTS viewed_at TIMESTAMPTZ;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS source_pdf_sha256 TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS final_pdf_sha256 TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS final_pdf_private BOOLEAN NOT NULL DEFAULT FALSE;
CREATE OR REPLACE FUNCTION document_signers_token_expiry() RETURNS trigger AS $$
BEGIN
  IF NEW.sign_token_hash IS NULL THEN
    NEW.token_expires_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.token_expires_at IS NULL THEN
      NEW.token_expires_at := NOW() + INTERVAL '30 days';
    END IF;
  ELSIF NEW.sign_token_hash IS DISTINCT FROM OLD.sign_token_hash
        AND NEW.token_expires_at IS NOT DISTINCT FROM OLD.token_expires_at THEN
    NEW.token_expires_at := NOW() + INTERVAL '30 days';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS document_signers_token_expiry_trg ON document_signers;
CREATE TRIGGER document_signers_token_expiry_trg
  BEFORE INSERT OR UPDATE ON document_signers
  FOR EACH ROW EXECUTE FUNCTION document_signers_token_expiry();
-- Links that were already out before expiry existed: 30 days from when
-- they were last minted.
UPDATE document_signers
   SET token_expires_at = updated_at + INTERVAL '30 days'
 WHERE sign_token_hash IS NOT NULL AND token_expires_at IS NULL;
-- Client portal invites: does adding a client (Add client, Ivy, a booking
-- that creates the client) email them an invite automatically? NULL means
-- the default, yes. Imports ignore it and stay quiet unless opted in.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS invite_new_clients BOOLEAN;
-- Autopay for recurring invoices (api/_lib/autopay.js). One agreement row
-- per (series, client) consent. The owner asks ('requested'), the client
-- agrees in the portal ('active', with an immutable snapshot of exactly
-- what they agreed to), and either side can stop it ('ended'). Ivy never
-- charges without an 'active' row for that series and client.
CREATE TABLE IF NOT EXISTS autopay_agreements (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  recurring_invoice_id UUID REFERENCES recurring_invoices(id) ON DELETE SET NULL,
  client_id            UUID REFERENCES clients(id) ON DELETE SET NULL,
  status               TEXT NOT NULL DEFAULT 'requested',
  requested_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  requested_by         UUID,
  request_emailed_at   TIMESTAMPTZ,
  authorized_at        TIMESTAMPTZ,
  consent_text         TEXT,
  consent_ip           TEXT,
  consent_user_agent   TEXT,
  consent_user_id      UUID,
  payment_method_id    TEXT,
  stripe_customer_id   TEXT,
  stripe_account       TEXT,
  card_brand           TEXT,
  card_last4           TEXT,
  livemode             BOOLEAN,
  max_amount_cents     INT,
  currency             TEXT,
  cadence              TEXT,
  start_date           DATE,
  series_name          TEXT,
  ended_at             TIMESTAMPTZ,
  ended_by             TEXT,
  ended_reason         TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $$ BEGIN
  ALTER TABLE autopay_agreements ADD CONSTRAINT autopay_agreements_status_chk
    CHECK (status IN ('requested', 'active', 'ended'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE autopay_agreements ADD CONSTRAINT autopay_agreements_active_has_consent
    CHECK (status <> 'active' OR (authorized_at IS NOT NULL AND consent_text IS NOT NULL
      AND payment_method_id IS NOT NULL AND max_amount_cents > 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS idx_autopay_agreements_ws ON autopay_agreements(workspace_id, recurring_invoice_id);
CREATE INDEX IF NOT EXISTS idx_autopay_agreements_client ON autopay_agreements(client_id) WHERE status <> 'ended';
CREATE UNIQUE INDEX IF NOT EXISTS uq_autopay_one_active
  ON autopay_agreements(recurring_invoice_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS uq_autopay_one_requested
  ON autopay_agreements(recurring_invoice_id) WHERE status = 'requested';
-- The consent snapshot is write-once: after authorized_at is set, the
-- words, the card, the cap and the evidence (time, IP, user agent) can
-- never change. Only status/ended_* move (to 'ended'), and the series /
-- client links may go NULL when those rows are deleted.
CREATE OR REPLACE FUNCTION autopay_consent_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.authorized_at IS NOT NULL THEN
    IF NEW.authorized_at IS DISTINCT FROM OLD.authorized_at
       OR NEW.consent_text IS DISTINCT FROM OLD.consent_text
       OR NEW.consent_ip IS DISTINCT FROM OLD.consent_ip
       OR NEW.consent_user_agent IS DISTINCT FROM OLD.consent_user_agent
       OR NEW.consent_user_id IS DISTINCT FROM OLD.consent_user_id
       OR NEW.payment_method_id IS DISTINCT FROM OLD.payment_method_id
       OR NEW.card_brand IS DISTINCT FROM OLD.card_brand
       OR NEW.card_last4 IS DISTINCT FROM OLD.card_last4
       OR NEW.max_amount_cents IS DISTINCT FROM OLD.max_amount_cents
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.cadence IS DISTINCT FROM OLD.cadence
       OR NEW.start_date IS DISTINCT FROM OLD.start_date
       OR NEW.series_name IS DISTINCT FROM OLD.series_name
       OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR (NEW.recurring_invoice_id IS DISTINCT FROM OLD.recurring_invoice_id AND NEW.recurring_invoice_id IS NOT NULL)
       OR (NEW.client_id IS DISTINCT FROM OLD.client_id AND NEW.client_id IS NOT NULL) THEN
      RAISE EXCEPTION 'autopay consent is immutable';
    END IF;
  END IF;
  IF OLD.status = 'ended' AND NEW.status <> 'ended' THEN
    RAISE EXCEPTION 'an ended autopay agreement cannot be reopened';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS autopay_consent_immutable_trg ON autopay_agreements;
CREATE TRIGGER autopay_consent_immutable_trg
  BEFORE UPDATE ON autopay_agreements
  FOR EACH ROW EXECUTE FUNCTION autopay_consent_immutable();
-- One automatic charge per approved billing period. The first attempt on
-- an invoice takes the approval's slot for that period (api/_lib/autopay.js
-- claimPeriod); a second invoice of the same series inside the period is
-- sent to pay by link instead. Without this an owner could move the
-- schedule into the past and have every missed invoice charged in one
-- night. These two are bookkeeping, not consent, so the trigger above
-- does not guard them.
ALTER TABLE autopay_agreements ADD COLUMN IF NOT EXISTS period_claimed_at TIMESTAMPTZ;
ALTER TABLE autopay_agreements ADD COLUMN IF NOT EXISTS period_invoice_id UUID;
-- Per-invoice autopay state. autopay_status: 'charging' (claimed, Stripe
-- call in flight), 'succeeded', 'processing', 'retry_scheduled', 'failed',
-- 'skipped' (series has autopay but this invoice could not use it; the
-- reason is in autopay_skip_reason). autopay_attempts doubles as the
-- idempotency-key suffix, so each attempt is exactly one PaymentIntent.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_agreement_id UUID REFERENCES autopay_agreements(id) ON DELETE SET NULL;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_status TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_last_attempt_at TIMESTAMPTZ;
-- How many times the client's saved card has been REFUSED on this invoice
-- from the pay page ("pay with my saved card"). Part of that charge's
-- idempotency key (api/_lib/savedCards.js): the payment provider replays
-- its first answer for a repeated key for 24 hours, so without a counter a
-- refusal was replayed on every later try that day.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS saved_card_attempts INT NOT NULL DEFAULT 0;
-- The pay link a client opened from their own signed-in portal (api/me/
-- invoices/[id]/access-link.js): its hash and when it was made. For a short
-- while that exact link may charge the client's saved card; the emailed
-- link, which can be forwarded, never can (api/_lib/invoicePayer.js).
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS portal_link_hash TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS portal_link_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_retry_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_failed_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_failure_code TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_failure_reason TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_skip_reason TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_card_brand TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_card_last4 TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_payment_intent TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_amount_cents INT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS autopay_claimed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_invoices_autopay_due
  ON invoices(autopay_retry_at) WHERE autopay_status IN ('retry_scheduled', 'charging');
-- Possible duplicate clients and merging two records into one
-- (api/_lib/clientDuplicates.js, api/_lib/clientMerge.js).
-- client_duplicate_dismissals: pairs the owner marked "Not the same person",
-- stored with client_a_id < client_b_id so a pair never comes back.
CREATE TABLE IF NOT EXISTS client_duplicate_dismissals (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_a_id  UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  client_b_id  UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  dismissed_by UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (client_a_id < client_b_id),
  PRIMARY KEY (workspace_id, client_a_id, client_b_id)
);
CREATE INDEX IF NOT EXISTS idx_client_dup_dismissals_b ON client_duplicate_dismissals(client_b_id);
-- One row per merge: who, when, both ids, a snapshot of the removed record
-- (and of the kept one before), what moved and any duplicate rows that were
-- dropped because the kept client already had the same thing (for example
-- the same program badge). No foreign keys to clients: the record must
-- outlive both rows. current_client_id follows later merges (A into B, then
-- B into C: A's row points at C), so records that are never re-pointed
-- (cancellation policy acceptances) can still be shown under the right
-- client. One row per removed client makes a merge happen exactly once.
CREATE TABLE IF NOT EXISTS client_merges (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kept_client_id    UUID NOT NULL,
  removed_client_id UUID NOT NULL,
  current_client_id UUID,
  merged_by         UUID,
  via               TEXT NOT NULL DEFAULT 'app',
  field_choices     JSONB NOT NULL DEFAULT '{}'::jsonb,
  removed_snapshot  JSONB NOT NULL DEFAULT '{}'::jsonb,
  kept_before       JSONB,
  moved             JSONB NOT NULL DEFAULT '{}'::jsonb,
  dropped           JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_client_merges_removed ON client_merges(workspace_id, removed_client_id);
CREATE INDEX IF NOT EXISTS idx_client_merges_current ON client_merges(workspace_id, current_client_id);
-- When the merged client is deleted later, the personal details kept in
-- its merge records go too; who merged, when, and the ids stay.
CREATE OR REPLACE FUNCTION client_merges_scrub() RETURNS trigger AS $$
BEGIN
  UPDATE client_merges
     SET removed_snapshot = jsonb_build_object('scrubbed', true),
         kept_before = NULL, dropped = '[]'::jsonb, field_choices = '{}'::jsonb
   WHERE workspace_id = OLD.workspace_id AND current_client_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS clients_merge_scrub_trg ON clients;
CREATE TRIGGER clients_merge_scrub_trg
  AFTER DELETE ON clients
  FOR EACH ROW EXECUTE FUNCTION client_merges_scrub();
-- Autopay consent stays write-once, with one exception: a client merge may
-- move an agreement to the kept client of the SAME business (the merge sets
-- ivy.client_merge to that workspace id for its own transaction only). The
-- consent words, card, cap and evidence never change.
CREATE OR REPLACE FUNCTION autopay_consent_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.authorized_at IS NOT NULL THEN
    IF NEW.authorized_at IS DISTINCT FROM OLD.authorized_at
       OR NEW.consent_text IS DISTINCT FROM OLD.consent_text
       OR NEW.consent_ip IS DISTINCT FROM OLD.consent_ip
       OR NEW.consent_user_agent IS DISTINCT FROM OLD.consent_user_agent
       OR NEW.consent_user_id IS DISTINCT FROM OLD.consent_user_id
       OR NEW.payment_method_id IS DISTINCT FROM OLD.payment_method_id
       OR NEW.card_brand IS DISTINCT FROM OLD.card_brand
       OR NEW.card_last4 IS DISTINCT FROM OLD.card_last4
       OR NEW.max_amount_cents IS DISTINCT FROM OLD.max_amount_cents
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.cadence IS DISTINCT FROM OLD.cadence
       OR NEW.start_date IS DISTINCT FROM OLD.start_date
       OR NEW.series_name IS DISTINCT FROM OLD.series_name
       OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR (NEW.recurring_invoice_id IS DISTINCT FROM OLD.recurring_invoice_id AND NEW.recurring_invoice_id IS NOT NULL)
       OR (NEW.client_id IS DISTINCT FROM OLD.client_id AND NEW.client_id IS NOT NULL
           AND NOT (COALESCE(current_setting('ivy.client_merge', true), '') = OLD.workspace_id::text
                    AND EXISTS (SELECT 1 FROM clients c WHERE c.id = NEW.client_id AND c.workspace_id = OLD.workspace_id))) THEN
      RAISE EXCEPTION 'autopay consent is immutable';
    END IF;
  END IF;
  IF OLD.status = 'ended' AND NEW.status <> 'ended' THEN
    RAISE EXCEPTION 'an ended autopay agreement cannot be reopened';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- The merge itself: ONE statement, so ONE transaction. Everything that
-- points at the removed client (every uuid column named *client_id or with
-- a foreign key to clients, found from the catalog so a future table is
-- included) moves to the kept client, the kept record takes the chosen
-- field values, the removed row is deleted and the merge is recorded.
-- Raises merge_refused:<code> when it must not run; returns
-- {status: 'already_merged'} when this removed client was merged before.
-- Cancellation policy acceptances are permanent evidence and are NOT
-- edited: client_merges maps their old client id to the kept client.
CREATE OR REPLACE FUNCTION ivy_merge_clients(
  p_ws UUID, p_keep UUID, p_remove UUID, p_actor UUID, p_via TEXT, p_choices JSONB, p_email_types TEXT[]
) RETURNS JSONB AS $merge$
DECLARE
  k clients%ROWTYPE;
  r clients%ROWTYPE;
  prior client_merges%ROWTYPE;
  ref RECORD;
  dm RECORD;
  n BIGINT;
  moved JSONB := '{}'::jsonb;
  dropped JSONB := '[]'::jsonb;
  dropped_row JSONB;
  row_ctid TID;
  upd TEXT;
  kt UUID;
  rt UUID;
  other UUID;
  existing UUID;
  ch JSONB := COALESCE(p_choices, '{}'::jsonb);
  v_name TEXT; v_email TEXT; v_phone TEXT; v_stage TEXT; v_notes TEXT; v_extra TEXT := '';
  phone_from_r BOOLEAN; addr_from_r BOOLEAN; bday_from_r BOOLEAN; card_from_r BOOLEAN;
  r_autopay BOOLEAN; k_autopay BOOLEAN;
  v_prefs JSONB := '{}'::jsonb;
  pk TEXT;
  v_custom JSONB;
  v_tags TEXT[];
  v_ref UUID;
  t TEXT;
  merge_id UUID;
  old_emails TEXT[];
  old_names TEXT[];
  old_phones TEXT[];
BEGIN
  IF p_keep IS NULL OR p_remove IS NULL OR p_keep = p_remove THEN
    RAISE EXCEPTION 'merge_refused:same_client';
  END IF;
  SELECT * INTO prior FROM client_merges WHERE workspace_id = p_ws AND removed_client_id = p_remove;
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'already_merged', 'merge_id', prior.id,
      'kept_client_id', COALESCE(prior.current_client_id, prior.kept_client_id), 'moved', prior.moved);
  END IF;

  PERFORM 1 FROM clients WHERE workspace_id = p_ws AND id IN (p_keep, p_remove) ORDER BY id FOR UPDATE;
  SELECT * INTO r FROM clients WHERE id = p_remove AND workspace_id = p_ws;
  IF NOT FOUND THEN
    SELECT * INTO prior FROM client_merges WHERE workspace_id = p_ws AND removed_client_id = p_remove;
    IF FOUND THEN
      RETURN jsonb_build_object('status', 'already_merged', 'merge_id', prior.id,
        'kept_client_id', COALESCE(prior.current_client_id, prior.kept_client_id), 'moved', prior.moved);
    END IF;
    RAISE EXCEPTION 'merge_refused:not_found';
  END IF;
  SELECT * INTO k FROM clients WHERE id = p_keep AND workspace_id = p_ws;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM client_merges WHERE workspace_id = p_ws AND removed_client_id = p_keep) THEN
      RAISE EXCEPTION 'merge_refused:keep_merged';
    END IF;
    RAISE EXCEPTION 'merge_refused:not_found';
  END IF;
  IF k.user_id IS NOT NULL AND r.user_id IS NOT NULL AND k.user_id <> r.user_id THEN
    RAISE EXCEPTION 'merge_refused:both_claimed';
  END IF;
  k_autopay := EXISTS (SELECT 1 FROM autopay_agreements WHERE workspace_id = p_ws AND client_id = p_keep AND status = 'active');
  r_autopay := EXISTS (SELECT 1 FROM autopay_agreements WHERE workspace_id = p_ws AND client_id = p_remove AND status = 'active');
  IF k_autopay AND r_autopay AND EXISTS (
       SELECT 1 FROM autopay_agreements ak, autopay_agreements ar
        WHERE ak.workspace_id = p_ws AND ak.client_id = p_keep AND ak.status = 'active'
          AND ar.workspace_id = p_ws AND ar.client_id = p_remove AND ar.status = 'active'
          AND (ar.payment_method_id IS DISTINCT FROM ak.payment_method_id
               OR ar.stripe_customer_id IS DISTINCT FROM ak.stripe_customer_id)) THEN
    RAISE EXCEPTION 'merge_refused:autopay_cards';
  END IF;

  PERFORM set_config('ivy.client_merge', p_ws::text, true);

  SELECT id INTO kt FROM message_threads WHERE workspace_id = p_ws AND client_id = p_keep;
  SELECT id INTO rt FROM message_threads WHERE workspace_id = p_ws AND client_id = p_remove;
  IF rt IS NOT NULL THEN
    SELECT COUNT(*) INTO n FROM messages WHERE thread_id = rt;
    IF kt IS NULL THEN
      UPDATE message_threads SET client_id = p_keep WHERE id = rt;
      moved := moved || jsonb_build_object('message_threads.client_id', 1);
    ELSE
      UPDATE messages SET thread_id = kt WHERE thread_id = rt;
      UPDATE message_threads mt
         SET unread_biz = mt.unread_biz + x.unread_biz,
             unread_client = mt.unread_client + x.unread_client,
             last_message_at = GREATEST(mt.last_message_at, x.last_message_at),
             last_message_preview = CASE WHEN x.last_message_at IS NOT NULL
                                          AND (mt.last_message_at IS NULL OR x.last_message_at > mt.last_message_at)
                                         THEN x.last_message_preview ELSE mt.last_message_preview END
        FROM message_threads x
       WHERE mt.id = kt AND x.id = rt;
      DELETE FROM message_threads WHERE id = rt;
    END IF;
    IF n > 0 THEN moved := moved || jsonb_build_object('messages', n); END IF;
  END IF;

  FOR dm IN SELECT * FROM client_dm_threads
             WHERE workspace_id = p_ws AND (client_a_id = p_remove OR client_b_id = p_remove) LOOP
    other := CASE WHEN dm.client_a_id = p_remove THEN dm.client_b_id ELSE dm.client_a_id END;
    IF other = p_keep THEN
      dropped := dropped || jsonb_build_array(jsonb_build_object('table', 'client_dm_threads', 'row', to_jsonb(dm),
        'messages', (SELECT COALESCE(jsonb_agg(to_jsonb(cm)), '[]'::jsonb) FROM client_dm_messages cm WHERE cm.thread_id = dm.id)));
      DELETE FROM client_dm_threads WHERE id = dm.id;
      CONTINUE;
    END IF;
    existing := NULL;
    SELECT id INTO existing FROM client_dm_threads
     WHERE workspace_id = p_ws AND client_a_id = LEAST(p_keep, other) AND client_b_id = GREATEST(p_keep, other);
    IF existing IS NOT NULL THEN
      UPDATE client_dm_messages SET thread_id = existing WHERE thread_id = dm.id;
      UPDATE client_dm_threads
         SET last_message_at = GREATEST(last_message_at, dm.last_message_at),
             last_message_preview = CASE WHEN dm.last_message_at IS NOT NULL
                                          AND (last_message_at IS NULL OR dm.last_message_at > last_message_at)
                                         THEN dm.last_message_preview ELSE last_message_preview END
       WHERE id = existing;
      DELETE FROM client_dm_threads WHERE id = dm.id;
    ELSIF (dm.client_a_id = p_remove) = (p_keep < other) THEN
      UPDATE client_dm_threads
         SET client_a_id = LEAST(p_keep, other), client_b_id = GREATEST(p_keep, other)
       WHERE id = dm.id;
    ELSE
      UPDATE client_dm_threads
         SET client_a_id = LEAST(p_keep, other), client_b_id = GREATEST(p_keep, other),
             unread_a = dm.unread_b, unread_b = dm.unread_a,
             archived_a = dm.archived_b, archived_b = dm.archived_a
       WHERE id = dm.id;
    END IF;
    moved := moved || jsonb_build_object('client_dm_threads', COALESCE((moved->>'client_dm_threads')::int, 0) + 1);
  END LOOP;
  DELETE FROM client_dm_blocks WHERE workspace_id = p_ws
     AND ((blocker_client_id = p_remove AND blocked_client_id = p_keep) OR (blocker_client_id = p_keep AND blocked_client_id = p_remove));
  DELETE FROM client_dm_mutes WHERE workspace_id = p_ws
     AND ((muter_client_id = p_remove AND muted_client_id = p_keep) OR (muter_client_id = p_keep AND muted_client_id = p_remove));

  INSERT INTO client_duplicate_dismissals (workspace_id, client_a_id, client_b_id, dismissed_by, created_at)
  SELECT p_ws, LEAST(p_keep, d.o), GREATEST(p_keep, d.o), d.dismissed_by, d.created_at
    FROM (SELECT CASE WHEN client_a_id = p_remove THEN client_b_id ELSE client_a_id END AS o, dismissed_by, created_at
            FROM client_duplicate_dismissals
           WHERE workspace_id = p_ws AND (client_a_id = p_remove OR client_b_id = p_remove)) d
   WHERE d.o <> p_keep
  ON CONFLICT DO NOTHING;
  DELETE FROM client_duplicate_dismissals WHERE workspace_id = p_ws AND (client_a_id = p_remove OR client_b_id = p_remove);

  FOR ref IN
    SELECT cl.relname::text AS tbl, a.attname::text AS col,
           EXISTS (SELECT 1 FROM pg_attribute w WHERE w.attrelid = cl.oid AND w.attname = 'workspace_id' AND NOT w.attisdropped) AS has_ws
      FROM pg_attribute a
      JOIN pg_class cl ON cl.oid = a.attrelid
     WHERE cl.relnamespace = current_schema()::regnamespace
       AND cl.relkind IN ('r', 'p')
       AND a.attnum > 0 AND NOT a.attisdropped
       AND a.atttypid = 'uuid'::regtype
       AND (a.attname ~ 'client_id$' OR a.attname IN ('client_a_id', 'client_b_id')
            OR EXISTS (SELECT 1 FROM pg_constraint con
                        WHERE con.conrelid = cl.oid AND con.contype = 'f'
                          AND con.confrelid = 'clients'::regclass AND a.attnum = ANY (con.conkey)))
       AND cl.relname NOT IN ('client_merges', 'client_duplicate_dismissals', 'cancellation_policy_acceptances',
                              'message_threads', 'client_dm_threads')
     ORDER BY 1, 2
  LOOP
    IF ref.has_ws THEN
      upd := format('UPDATE %I SET %I = $1 WHERE %I = $2 AND workspace_id = $3', ref.tbl, ref.col, ref.col);
    ELSE
      upd := format('UPDATE %I SET %I = $1 WHERE %I = $2', ref.tbl, ref.col, ref.col);
    END IF;
    BEGIN
      EXECUTE upd USING p_keep, p_remove, p_ws;
      GET DIAGNOSTICS n = ROW_COUNT;
    EXCEPTION WHEN unique_violation OR exclusion_violation THEN
      n := 0;
      FOR row_ctid IN EXECUTE format('SELECT ctid FROM %I WHERE %I = $1', ref.tbl, ref.col)
                             || CASE WHEN ref.has_ws THEN ' AND workspace_id = $2' ELSE '' END
                      USING p_remove, p_ws LOOP
        BEGIN
          EXECUTE format('UPDATE %I SET %I = $1 WHERE ctid = $2', ref.tbl, ref.col) USING p_keep, row_ctid;
          n := n + 1;
        EXCEPTION WHEN unique_violation OR exclusion_violation THEN
          EXECUTE format('SELECT to_jsonb(x) FROM %I x WHERE ctid = $1', ref.tbl) INTO dropped_row USING row_ctid;
          EXECUTE format('DELETE FROM %I WHERE ctid = $1', ref.tbl) USING row_ctid;
          dropped := dropped || jsonb_build_array(jsonb_build_object('table', ref.tbl, 'column', ref.col, 'row', dropped_row));
        END;
      END LOOP;
    END;
    IF n > 0 THEN
      moved := moved || jsonb_build_object(ref.tbl || '.' || ref.col, n);
    END IF;
  END LOOP;

  v_name := CASE WHEN ch->>'name' = 'remove' THEN COALESCE(NULLIF(btrim(r.name), ''), k.name)
                 ELSE COALESCE(NULLIF(btrim(k.name), ''), r.name) END;
  v_email := CASE WHEN ch->>'email' = 'remove' THEN COALESCE(NULLIF(btrim(r.email), ''), NULLIF(btrim(k.email), ''))
                  ELSE COALESCE(NULLIF(btrim(k.email), ''), NULLIF(btrim(r.email), '')) END;
  phone_from_r := NULLIF(btrim(r.phone), '') IS NOT NULL
                  AND (ch->>'phone' = 'remove' OR NULLIF(btrim(k.phone), '') IS NULL);
  v_phone := CASE WHEN phone_from_r THEN r.phone ELSE NULLIF(btrim(k.phone), '') END;
  addr_from_r := COALESCE(NULLIF(btrim(r.address), ''), NULLIF(btrim(r.address_street), ''), NULLIF(btrim(r.address_city), ''),
                          NULLIF(btrim(r.address_postal_code), '')) IS NOT NULL
                 AND (ch->>'address' = 'remove'
                      OR COALESCE(NULLIF(btrim(k.address), ''), NULLIF(btrim(k.address_street), ''), NULLIF(btrim(k.address_city), ''),
                                  NULLIF(btrim(k.address_postal_code), '')) IS NULL);
  bday_from_r := r.birth_month IS NOT NULL AND (ch->>'birthday' = 'remove' OR k.birth_month IS NULL);
  v_stage := CASE WHEN ch->>'stage' = 'remove' THEN r.stage
                  WHEN ch->>'stage' = 'keep' THEN k.stage
                  WHEN k.stage = 'active' OR r.stage = 'active' THEN 'active'
                  WHEN k.stage = 'paused' OR r.stage = 'paused' THEN 'paused'
                  ELSE COALESCE(k.stage, r.stage) END;

  v_notes := COALESCE(k.notes, '');
  IF NULLIF(btrim(r.notes), '') IS NOT NULL AND position(btrim(r.notes) IN v_notes) = 0 THEN
    v_notes := CASE WHEN btrim(v_notes) = '' THEN btrim(r.notes) ELSE rtrim(v_notes) || chr(10) || chr(10) || btrim(r.notes) END;
  END IF;
  IF NULLIF(btrim(r.email), '') IS NOT NULL AND lower(btrim(r.email)) IS DISTINCT FROM lower(v_email) THEN
    v_extra := v_extra || ' Other email: ' || btrim(r.email) || '.';
  END IF;
  IF NULLIF(btrim(k.email), '') IS NOT NULL AND lower(btrim(k.email)) IS DISTINCT FROM lower(v_email) THEN
    v_extra := v_extra || ' Other email: ' || btrim(k.email) || '.';
  END IF;
  IF NULLIF(btrim(r.phone), '') IS NOT NULL AND r.phone IS DISTINCT FROM v_phone THEN
    v_extra := v_extra || ' Other phone: ' || btrim(r.phone) || '.';
  END IF;
  IF NULLIF(btrim(k.phone), '') IS NOT NULL AND k.phone IS DISTINCT FROM v_phone THEN
    v_extra := v_extra || ' Other phone: ' || btrim(k.phone) || '.';
  END IF;
  v_notes := CASE WHEN btrim(v_notes) = '' THEN '' ELSE rtrim(v_notes) || chr(10) || chr(10) END
             || 'Merged with ' || COALESCE(NULLIF(btrim(r.name), ''), 'another record') || ' on '
             || to_char(NOW() AT TIME ZONE 'UTC', 'Mon FMDD, YYYY') || '.' || v_extra;

  SELECT COALESCE(array_agg(s.tag ORDER BY s.ord), '{}'::text[]) INTO v_tags
    FROM (SELECT DISTINCT ON (lower(u.tag)) u.tag, u.ord
            FROM unnest(COALESCE(k.tags, '{}'::text[]) || COALESCE(r.tags, '{}'::text[])) WITH ORDINALITY AS u(tag, ord)
           WHERE NULLIF(btrim(u.tag), '') IS NOT NULL
           ORDER BY lower(u.tag), u.ord) s;

  v_custom := COALESCE(r.custom_fields, '{}'::jsonb) || COALESCE(k.custom_fields, '{}'::jsonb);
  IF jsonb_typeof(ch->'custom_fields') = 'object' THEN
    FOR pk, t IN SELECT key, value FROM jsonb_each_text(ch->'custom_fields') LOOP
      IF t = 'remove' AND COALESCE(r.custom_fields, '{}'::jsonb) ? pk THEN
        v_custom := v_custom || jsonb_build_object(pk, r.custom_fields->pk);
      END IF;
    END LOOP;
  END IF;

  FOR pk IN SELECT DISTINCT key FROM (
      SELECT key FROM jsonb_object_keys(CASE WHEN jsonb_typeof(k.notification_prefs) = 'object' THEN k.notification_prefs ELSE '{}'::jsonb END) AS key
      UNION SELECT key FROM jsonb_object_keys(CASE WHEN jsonb_typeof(r.notification_prefs) = 'object' THEN r.notification_prefs ELSE '{}'::jsonb END) AS key) u LOOP
    IF k.notification_prefs->pk = 'false'::jsonb OR r.notification_prefs->pk = 'false'::jsonb THEN
      v_prefs := v_prefs || jsonb_build_object(pk, false);
    ELSE
      v_prefs := v_prefs || jsonb_build_object(pk, COALESCE(k.notification_prefs->pk, r.notification_prefs->pk));
    END IF;
  END LOOP;
  FOR t IN SELECT DISTINCT o.type FROM client_email_optouts o
            WHERE o.workspace_id = p_ws AND o.cleared_at IS NULL
              AND (o.client_id IN (p_keep, p_remove)
                   OR o.email IN (lower(btrim(k.email)), lower(btrim(r.email)))) LOOP
    IF t = 'all' THEN
      FOREACH pk IN ARRAY COALESCE(p_email_types, '{}'::text[]) LOOP
        v_prefs := v_prefs || jsonb_build_object(pk, false);
      END LOOP;
    ELSE
      v_prefs := v_prefs || jsonb_build_object(t, false);
    END IF;
  END LOOP;

  card_from_r := r.payment_method_id IS NOT NULL
                 AND ((r_autopay AND NOT k_autopay) OR k.payment_method_id IS NULL);
  v_ref := CASE WHEN k.referred_by_client_id IS NOT NULL AND k.referred_by_client_id NOT IN (p_keep, p_remove) THEN k.referred_by_client_id
                WHEN r.referred_by_client_id IS NOT NULL AND r.referred_by_client_id NOT IN (p_keep, p_remove) THEN r.referred_by_client_id
                ELSE NULL END;

  UPDATE client_merges SET current_client_id = p_keep
   WHERE workspace_id = p_ws AND current_client_id = p_remove;
  DELETE FROM clients WHERE id = p_remove AND workspace_id = p_ws;

  UPDATE clients SET
    name = v_name,
    email = v_email,
    phone = v_phone,
    sms_stopped_at = GREATEST(k.sms_stopped_at, r.sms_stopped_at),
    sms_consent_at = CASE WHEN k.sms_stopped_at IS NOT NULL OR r.sms_stopped_at IS NOT NULL THEN NULL
                          WHEN k.phone IS NOT DISTINCT FROM r.phone THEN COALESCE(k.sms_consent_at, r.sms_consent_at)
                          WHEN phone_from_r THEN r.sms_consent_at ELSE k.sms_consent_at END,
    stage = v_stage,
    tags = v_tags,
    notes = v_notes,
    custom_fields = v_custom,
    notification_prefs = v_prefs,
    lifetime_value = COALESCE(k.lifetime_value, 0) + COALESCE(r.lifetime_value, 0),
    source = COALESCE(NULLIF(btrim(k.source), ''), r.source),
    joined_at = LEAST(k.joined_at, r.joined_at),
    last_seen_at = GREATEST(k.last_seen_at, r.last_seen_at),
    created_at = LEAST(k.created_at, r.created_at),
    referred_by_client_id = v_ref,
    invite_sent_at = COALESCE(k.invite_sent_at, r.invite_sent_at),
    move_announced_at = GREATEST(k.move_announced_at, r.move_announced_at),
    user_id = COALESCE(k.user_id, r.user_id),
    portal_hidden_at = CASE WHEN k.user_id IS NULL AND r.user_id IS NOT NULL THEN r.portal_hidden_at ELSE k.portal_hidden_at END,
    profile_shared_at = CASE WHEN k.user_id IS NULL AND r.user_id IS NOT NULL THEN r.profile_shared_at ELSE k.profile_shared_at END,
    address = CASE WHEN addr_from_r THEN r.address ELSE k.address END,
    address_street = CASE WHEN addr_from_r THEN r.address_street ELSE k.address_street END,
    address_city = CASE WHEN addr_from_r THEN r.address_city ELSE k.address_city END,
    address_region = CASE WHEN addr_from_r THEN r.address_region ELSE k.address_region END,
    address_postal_code = CASE WHEN addr_from_r THEN r.address_postal_code ELSE k.address_postal_code END,
    address_country = CASE WHEN addr_from_r THEN r.address_country ELSE k.address_country END,
    birth_month = CASE WHEN bday_from_r THEN r.birth_month ELSE k.birth_month END,
    birth_day = CASE WHEN bday_from_r THEN r.birth_day ELSE k.birth_day END,
    birth_year = CASE WHEN bday_from_r THEN r.birth_year ELSE k.birth_year END,
    stripe_customer_id = CASE WHEN card_from_r THEN r.stripe_customer_id ELSE COALESCE(k.stripe_customer_id, r.stripe_customer_id) END,
    payment_method_id = CASE WHEN card_from_r THEN r.payment_method_id ELSE k.payment_method_id END,
    payment_method_brand = CASE WHEN card_from_r THEN r.payment_method_brand ELSE k.payment_method_brand END,
    payment_method_last4 = CASE WHEN card_from_r THEN r.payment_method_last4 ELSE k.payment_method_last4 END,
    payment_method_exp_month = CASE WHEN card_from_r THEN r.payment_method_exp_month ELSE k.payment_method_exp_month END,
    payment_method_exp_year = CASE WHEN card_from_r THEN r.payment_method_exp_year ELSE k.payment_method_exp_year END,
    photo_url = COALESCE(NULLIF(btrim(k.photo_url), ''), r.photo_url),
    attachments = CASE WHEN jsonb_typeof(k.attachments) = 'array' AND jsonb_typeof(r.attachments) = 'array' THEN k.attachments || r.attachments
                       ELSE COALESCE(k.attachments, r.attachments) END,
    gallery_photos = CASE WHEN jsonb_typeof(k.gallery_photos) = 'array' AND jsonb_typeof(r.gallery_photos) = 'array' THEN k.gallery_photos || r.gallery_photos
                          ELSE COALESCE(k.gallery_photos, r.gallery_photos) END,
    reminder_settings = COALESCE(k.reminder_settings, r.reminder_settings),
    pronouns = COALESCE(NULLIF(btrim(k.pronouns), ''), r.pronouns),
    occupation = COALESCE(NULLIF(btrim(k.occupation), ''), r.occupation),
    preferred_contact = COALESCE(NULLIF(btrim(k.preferred_contact), ''), r.preferred_contact),
    emergency_name = COALESCE(NULLIF(btrim(k.emergency_name), ''), r.emergency_name),
    emergency_phone = COALESCE(NULLIF(btrim(k.emergency_phone), ''), r.emergency_phone),
    emergency_relationship = COALESCE(NULLIF(btrim(k.emergency_relationship), ''), r.emergency_relationship),
    updated_at = NOW()
  WHERE id = p_keep AND workspace_id = p_ws;

  old_emails := ARRAY(SELECT DISTINCT lower(btrim(e)) FROM unnest(ARRAY[k.email, r.email]) e
                       WHERE NULLIF(btrim(e), '') IS NOT NULL AND lower(btrim(e)) IS DISTINCT FROM lower(v_email));
  old_names := ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[k.name, r.name]) x WHERE x IS NOT NULL AND x <> v_name);
  old_phones := ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[k.phone, r.phone]) x WHERE NULLIF(btrim(x), '') IS NOT NULL AND x IS DISTINCT FROM v_phone);
  FOR ref IN
    SELECT cl.relname::text AS tbl,
           bool_or(a.attname = 'client_email') AS has_email,
           bool_or(a.attname = 'client_name') AS has_name,
           bool_or(a.attname = 'client_phone') AS has_phone
      FROM pg_class cl JOIN pg_attribute a ON a.attrelid = cl.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE cl.relnamespace = current_schema()::regnamespace AND cl.relkind IN ('r', 'p')
       AND a.attname IN ('client_email', 'client_name', 'client_phone')
       AND EXISTS (SELECT 1 FROM pg_attribute c1 WHERE c1.attrelid = cl.oid AND c1.attname = 'client_id' AND NOT c1.attisdropped)
       AND EXISTS (SELECT 1 FROM pg_attribute w1 WHERE w1.attrelid = cl.oid AND w1.attname = 'workspace_id' AND NOT w1.attisdropped)
     GROUP BY cl.relname
     ORDER BY 1
  LOOP
    IF ref.has_email AND v_email IS NOT NULL AND cardinality(old_emails) > 0 THEN
      EXECUTE format('UPDATE %I SET client_email = $1 WHERE workspace_id = $2 AND client_id = $3 AND lower(client_email) = ANY ($4)', ref.tbl)
        USING v_email, p_ws, p_keep, old_emails;
    END IF;
    IF ref.has_name AND cardinality(old_names) > 0 THEN
      EXECUTE format('UPDATE %I SET client_name = $1 WHERE workspace_id = $2 AND client_id = $3 AND client_name = ANY ($4)', ref.tbl)
        USING v_name, p_ws, p_keep, old_names;
    END IF;
    IF ref.has_phone AND v_phone IS NOT NULL AND cardinality(old_phones) > 0 THEN
      EXECUTE format('UPDATE %I SET client_phone = $1 WHERE workspace_id = $2 AND client_id = $3 AND client_phone = ANY ($4)', ref.tbl)
        USING v_phone, p_ws, p_keep, old_phones;
    END IF;
  END LOOP;

  INSERT INTO client_merges (workspace_id, kept_client_id, removed_client_id, current_client_id, merged_by, via,
                             field_choices, removed_snapshot, kept_before, moved, dropped)
  VALUES (p_ws, p_keep, p_remove, p_keep, p_actor, COALESCE(NULLIF(p_via, ''), 'app'),
          ch, to_jsonb(r), to_jsonb(k), moved, dropped)
  RETURNING id INTO merge_id;

  RETURN jsonb_build_object('status', 'merged', 'merge_id', merge_id, 'kept_client_id', p_keep,
                            'moved', moved, 'dropped', jsonb_array_length(dropped));
END;
$merge$ LANGUAGE plpgsql;

-- Accountability partner (api/_lib/accountability.js, api/cron/
-- accountability-partner.js). The on/off switch and the email channel are
-- users.notification_prefs keys 'accountability' / 'email_accountability'
-- (missing = on). accountability_prefs holds { frequency, kinds }.
-- Per business: when the partner last wrote (and on which owner-local
-- day, so it writes at most once a day), what it last mentioned (key ->
-- { at, fp }, so an unchanged item is not repeated every day), a "Not
-- today" snooze, the away check-in step (1 = the 3-day one sent, 2 = the
-- 7-day one sent) with when it was sent (a later last_active_at means the
-- owner came back, which resets it), and when the cron last looked.
ALTER TABLE users ADD COLUMN IF NOT EXISTS accountability_prefs JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS partner_last_sent_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS partner_last_sent_day DATE;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS partner_mentioned JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS partner_snoozed_day DATE;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS partner_away_step INT NOT NULL DEFAULT 0;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS partner_away_sent_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS partner_checked_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_message_threads_unread_biz ON message_threads(workspace_id) WHERE unread_biz > 0;
CREATE INDEX IF NOT EXISTS idx_bookings_deposit_review ON bookings(workspace_id) WHERE deposit_refund_request_status = 'pending';
-- Accountability partner tracking for the admin view (1.0.6). Counts only:
-- no message text, no client names. partner_events: one row per partner
-- message sent (kind, push devices reached, emailed), per "Not today",
-- per turn off / on (source: settings = after the warning, ivy = through
-- Ivy's approval card, other = a route without the warning), and per
-- "Keep it on" on the warning. opened_at: the owner used the app within
-- 24h after a send (any visit). clicked_at: the owner opened the app from
-- that message's own link (push, bell or email).
CREATE TABLE IF NOT EXISTS partner_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  kind TEXT,
  source TEXT,
  push_devices INT,
  emailed BOOLEAN,
  item_count INT,
  opened_at TIMESTAMPTZ,
  clicked_at TIMESTAMPTZ,
  click_channel TEXT,
  ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partner_events_event_time ON partner_events(event, created_at);
CREATE INDEX IF NOT EXISTS idx_partner_events_unopened
  ON partner_events(user_id, created_at) WHERE event = 'sent' AND opened_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_events_ref ON partner_events(ref) WHERE ref IS NOT NULL;
-- One row per item a partner message named. cleared_at: the first check
-- that found none of the named things still waiting; settled: no more
-- checks (cleared, or 48 hours passed).
CREATE TABLE IF NOT EXISTS partner_mentions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID REFERENCES partner_events(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  signal_key TEXT NOT NULL,
  item_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  mentioned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checked_at TIMESTAMPTZ,
  cleared_at TIMESTAMPTZ,
  settled BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_partner_mentions_open ON partner_mentions(checked_at NULLS FIRST) WHERE settled = FALSE;
CREATE INDEX IF NOT EXISTS idx_partner_mentions_time ON partner_mentions(mentioned_at);
-- Turn-offs from the settings screen before tracking began (the 1.0.6
-- screen always shows the warning first), from the workspace audit log.
-- Skips any turn-off already tracked (the full migration path can re-run
-- this statement; tracked rows have no ref).
INSERT INTO partner_events (workspace_id, user_id, event, source, ref, created_at)
SELECT ae.workspace_id, w.owner_id, 'turned_off', 'settings', 'audit:' || ae.id::text, ae.created_at
  FROM audit_events ae
  JOIN workspaces w ON w.id = ae.workspace_id
 WHERE ae.action = 'accountability_partner.off'
   AND ae.created_at >= '2026-11-01'
   AND NOT EXISTS (
     SELECT 1 FROM partner_events pe
      WHERE pe.workspace_id = ae.workspace_id AND pe.event = 'turned_off' AND pe.ref IS NULL
        AND pe.created_at BETWEEN ae.created_at - INTERVAL '2 minutes' AND ae.created_at + INTERVAL '2 minutes')
ON CONFLICT (ref) WHERE ref IS NOT NULL DO NOTHING;
-- Scale indexes for platform-wide crons and the Clients list (1.0.6 perf
-- review). booking-reminders (every 10 minutes) filters on a UTC date range
-- across every workspace; review-requests (hourly) checks each client's
-- 30-day cooldown; the Clients tab sorts by last seen.
CREATE INDEX IF NOT EXISTS idx_bookings_date_active ON bookings (date) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_bookings_review_requested
  ON bookings (workspace_id, review_requested_at) WHERE review_requested_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_clients_ws_recent
  ON clients (workspace_id, (COALESCE(last_seen_at, joined_at)) DESC);
-- Foreign keys Postgres checks on every delete. Without these, deleting one
-- invoice read the whole bookings table twice (collect / fee invoice links)
-- and deleting one client read every invoice and thread on the platform, so
-- deleting a business (data retention, admin) could run for hours.
CREATE INDEX IF NOT EXISTS idx_bookings_collect_invoice ON bookings (collect_invoice_id) WHERE collect_invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bookings_fee_invoice ON bookings (fee_invoice_id) WHERE fee_invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_client ON invoices (client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_message_threads_client ON message_threads (client_id);
-- Virtual service meeting links (1.0.6). A virtual service's location_label
-- is the meeting link sent in confirmations and Join buttons; saves now
-- accept only https links (cleanMeetingLink in api/_lib/calendar.js, same
-- pattern as below). One-off clean-up of links saved before that check:
--   1. A link that is not https even after upgrading http:// is removed
--      from the service and kept, word for word, in meeting_link_removed.
--      The owner's Services screen shows it so they can re-enter it; it is
--      cleared when they save a new link, change the location, or dismiss it.
--   2. An http:// link becomes the same link with https://.
--   3. Bookings carry a copy of the service link (video_room_url): the same
--      rule, except a removed copy is just cleared (the service keeps the
--      owner's text; bookings have no owner-edited link of their own).
-- Idempotent: after one run every stored link matches, so reruns change nothing.
ALTER TABLE services ADD COLUMN IF NOT EXISTS meeting_link_removed TEXT;
UPDATE services
   SET meeting_link_removed = location_label, location_label = NULL
 WHERE location_type = 'virtual' AND location_label IS NOT NULL AND btrim(location_label) <> ''
   AND NOT (regexp_replace(btrim(location_label), '^http://', 'https://', 'i') ~* '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?#][^[:space:]]*)?$');
UPDATE services
   SET location_label = regexp_replace(btrim(location_label), '^http://', 'https://', 'i')
 WHERE location_type = 'virtual' AND btrim(location_label) ~* '^http://';
UPDATE bookings
   SET video_room_url = NULL
 WHERE video_room_url IS NOT NULL
   AND NOT (regexp_replace(btrim(video_room_url), '^http://', 'https://', 'i') ~* '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?#][^[:space:]]*)?$');
UPDATE bookings
   SET video_room_url = regexp_replace(btrim(video_room_url), '^http://', 'https://', 'i')
 WHERE video_room_url ~* '^[[:space:]]*http://';

-- Per-payment ledger for invoices (1.0.6 money review). paid_amount on an
-- invoice is a running total of every payment; this keeps each payment as
-- its own row so a refund goes back to the payment that took the money,
-- one provider refund per payment, and a refund made in a payment
-- dashboard against ANY of an invoice's payments finds its row.
-- provider_payment_id is the Stripe payment intent, Square payment id or
-- PayPal capture id (NULL for money the owner recorded by hand); unique per
-- provider within a business, so a webhook retry never adds a second row.
-- refunded_amount never passes amount. refund_ids are the provider refund
-- ids already counted, so a refund the app made and the webhook that
-- reports it count once. backfilled = made from the invoice's own totals
-- for an invoice paid before this table existed.
CREATE TABLE IF NOT EXISTS invoice_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('stripe', 'square', 'paypal', 'gift_card', 'manual')),
  provider_payment_id TEXT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  currency TEXT,
  refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  refund_ids TEXT[] NOT NULL DEFAULT '{}',
  backfilled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT invoice_payments_refund_range CHECK (refunded_amount >= 0 AND refunded_amount <= amount)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_payments_provider_id
  ON invoice_payments (workspace_id, provider, provider_payment_id) WHERE provider_payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_payments_backfill
  ON invoice_payments (invoice_id) WHERE backfilled;
CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice
  ON invoice_payments (workspace_id, invoice_id, created_at DESC);
-- One in-app refund per invoice at a time (a lease, so a crashed request
-- frees it after a couple of minutes).
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_started_at TIMESTAMPTZ;
-- Backfill: one marked row per paid or part-paid invoice that has none,
-- from what the invoice knows (the latest payment id and paid_amount).
-- The provider is read the same way the refund path always has (PayPal by
-- paid_method; Stripe ids start pi_ / ch_; another id is Square; no id is
-- money recorded by hand, or a gift card that covered it all).
INSERT INTO invoice_payments (workspace_id, invoice_id, provider, provider_payment_id, amount, currency, refunded_amount, backfilled, created_at)
SELECT i.workspace_id, i.id,
       CASE
         WHEN i.stripe_payment_intent IS NULL THEN CASE WHEN i.paid_method = 'gift_card' THEN 'gift_card' ELSE 'manual' END
         WHEN i.paid_method = 'paypal' THEN 'paypal'
         WHEN i.stripe_payment_intent ~ '^(pi_|ch_)' THEN 'stripe'
         WHEN fs.payment_provider = 'square' OR i.paid_method = 'card' THEN 'square'
         WHEN fs.payment_provider = 'paypal' THEN 'paypal'
         ELSE 'stripe'
       END,
       i.stripe_payment_intent,
       i.paid_amount,
       i.currency,
       LEAST(GREATEST(COALESCE(i.refunded_amount, 0), 0), i.paid_amount),
       TRUE,
       COALESCE(i.paid_at, i.sent_at, i.created_at)
  FROM invoices i
  LEFT JOIN finance_settings fs ON fs.workspace_id = i.workspace_id
 WHERE i.paid_amount > 0
   AND i.status IN ('paid', 'refunded', 'sent', 'overdue', 'draft', 'voided')
   AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = i.id)
ON CONFLICT DO NOTHING;
-- Gift card refunds (1.0.6 money review): a refund gives back at most
-- what is left on the card, and while the processor refund is in flight
-- that amount is held off the balance so it cannot also be spent. The
-- refund sync (charge.refunded, or the in-app refund right after the
-- processor call) takes the refunded cents out of the hold instead of the
-- balance; a failed processor refund puts the hold back on the balance.
ALTER TABLE gift_cards ADD COLUMN IF NOT EXISTS refund_hold_cents INT NOT NULL DEFAULT 0;
-- When the hold was placed. A hold older than 15 minutes belongs to a
-- refund that never finished (the request died between the hold and the
-- processor call) and is put back on the balance at the next read.
ALTER TABLE gift_cards ADD COLUMN IF NOT EXISTS refund_hold_at TIMESTAMPTZ;
-- Revenue kept from one invoice, net of refunds: the ONE rule every
-- revenue figure uses (finance totals, dashboard, Ivy, goals, weekly recap,
-- client metrics, POS, tax / accounting exports, admin), so they cannot
-- drift. Money comes from the payment ledger (each payment minus what was
-- refunded from it), so a part payment refunded on an open invoice and the
-- full payment that followed count as what was really kept (total minus
-- every refund ever used to undercount that). Invoices with no ledger rows
-- fall back to paid_amount (or the total less any gift card, for old rows
-- with none) minus refunded. A gift card redemption counts as revenue for
-- the business (include_gift, the default); the platform view passes FALSE
-- because it counts the gift card when it is sold. Never below zero.
-- Callers still choose which statuses count (normally 'paid').
CREATE OR REPLACE FUNCTION invoice_net_revenue(i invoices, include_gift boolean DEFAULT TRUE)
RETURNS numeric LANGUAGE sql STABLE AS $fn$
  -- Capped at the invoice total: tax a payment processor added on top
  -- (Stripe Tax) is owed to the tax authority, not the business's income,
  -- and an accidental second payment is owed back to the client. Only
  -- when a total is recorded: invoices from before the total column (it
  -- defaults to 0) keep counting what was collected.
  SELECT CASE WHEN COALESCE(i.total, 0) > 0 THEN LEAST(y.v, i.total) ELSE y.v END
    FROM (SELECT GREATEST(0, CASE WHEN include_gift THEN x.money + x.gift ELSE x.money END) AS v
    FROM (
      SELECT
        CASE WHEN l.n > 0 THEN l.money
             WHEN i.paid_method = 'gift_card' THEN 0
             ELSE COALESCE(i.paid_amount,
                           CASE WHEN i.status IN ('paid', 'refunded')
                                THEN GREATEST(COALESCE(i.total, 0) - COALESCE(i.gift_card_credit_cents, 0) / 100.0, 0)
                                ELSE 0 END)
                  - COALESCE(i.refunded_amount, 0)
        END AS money,
        CASE WHEN l.gn > 0 THEN l.gift
             WHEN l.n = 0 AND i.paid_method = 'gift_card' THEN COALESCE(i.paid_amount, 0) - COALESCE(i.refunded_amount, 0)
             ELSE GREATEST(COALESCE(i.gift_card_credit_cents, 0) - COALESCE(i.gift_card_credit_restored_cents, 0), 0) / 100.0
        END AS gift
      FROM (
        SELECT COUNT(*) AS n,
               COUNT(*) FILTER (WHERE p.provider = 'gift_card') AS gn,
               COALESCE(SUM(p.amount - p.refunded_amount) FILTER (WHERE p.provider <> 'gift_card'), 0) AS money,
               COALESCE(SUM(p.amount - p.refunded_amount) FILTER (WHERE p.provider = 'gift_card'), 0) AS gift
          FROM invoice_payments p
         WHERE p.invoice_id = i.id AND p.workspace_id = i.workspace_id
      ) l
    ) x
    ) y
$fn$;
-- Platform revenue per business (admin): invoice revenue now comes from
-- invoice_net_revenue (cash only; gift cards count when sold, below).
CREATE OR REPLACE VIEW workspace_revenue AS
  SELECT w.id AS workspace_id,
         COALESCE(inv.amt, 0)::numeric(14,2) AS invoices,
         COALESCE(ord.amt, 0)::numeric(14,2) AS store_orders,
         COALESCE(prog.amt, 0)::numeric(14,2) AS programs,
         COALESCE(pkg.amt, 0)::numeric(14,2) AS packages,
         COALESCE(gc.amt, 0)::numeric(14,2) AS gift_cards,
         COALESCE(bk.amt, 0)::numeric(14,2) AS booking_payments,
         (COALESCE(inv.amt, 0) + COALESCE(ord.amt, 0) + COALESCE(prog.amt, 0)
          + COALESCE(pkg.amt, 0) + COALESCE(gc.amt, 0) + COALESCE(bk.amt, 0))::numeric(14,2) AS total,
         COALESCE(inv.currencies, 0) AS invoice_currencies
    FROM workspaces w
    LEFT JOIN (
      SELECT i.workspace_id,
             SUM(invoice_net_revenue(i, FALSE)) AS amt,
             COUNT(DISTINCT i.currency)::int AS currencies
        FROM invoices i WHERE i.status = 'paid' GROUP BY i.workspace_id
    ) inv ON inv.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(total) AS amt FROM orders WHERE status = 'paid' GROUP BY workspace_id
    ) ord ON ord.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(GREATEST(price_cents - COALESCE(refunded_cents, 0), 0)) / 100.0 AS amt
        FROM program_enrollments WHERE source = 'purchase' GROUP BY workspace_id
    ) prog ON prog.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(GREATEST(price - COALESCE(refunded_cents, 0) / 100.0, 0)) AS amt
        FROM client_packages
       WHERE (stripe_payment_intent IS NOT NULL OR stripe_session_id IS NOT NULL)
         AND bundle_session_id IS NULL AND program_enrollment_id IS NULL
       GROUP BY workspace_id
    ) pkg ON pkg.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id, SUM(GREATEST(original_amount_cents - COALESCE(refunded_cents, 0), 0)) / 100.0 AS amt
        FROM gift_cards WHERE stripe_payment_intent IS NOT NULL GROUP BY workspace_id
    ) gc ON gc.workspace_id = w.id
    LEFT JOIN (
      SELECT workspace_id,
             SUM(CASE WHEN deposit_paid_at IS NOT NULL THEN deposit_paid ELSE 0 END
               + CASE WHEN tip_charged_at IS NOT NULL THEN tip_amount ELSE 0 END
               + CASE WHEN fee_charged_at IS NOT NULL THEN fee_charged_amount ELSE 0 END) AS amt
        FROM bookings GROUP BY workspace_id
    ) bk ON bk.workspace_id = w.id;

-- 1.0.6 Booking requests ("confirm before it's final"). A service with
-- require_approval makes every public booking a REQUEST: the row holds the
-- slot (cancelled_at IS NULL, so every conflict check sees it) with
-- requested_at set and request_decided_at NULL until the owner approves
-- (request_decision 'approved'), declines ('declined'), the hold runs out
-- ('expired') or the client withdraws ('cancelled'). The last three also
-- set cancelled_at, which releases the slot. Reminders, fees, no-shows,
-- revenue and Google sync all skip a pending request
-- (api/_lib/bookingRequests.js PENDING_REQUEST_SQL / NOT_PENDING_SQL).
ALTER TABLE services ADD COLUMN IF NOT EXISTS require_approval BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS request_hold_hours INT NOT NULL DEFAULT 24;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_expires_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_decided_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_decision TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_decided_by UUID;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_message TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_card_setup_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_bookings_requests_open
  ON bookings(workspace_id, request_expires_at)
  WHERE requested_at IS NOT NULL AND request_decided_at IS NULL AND cancelled_at IS NULL;

-- 1.0.6 Waitlist, second pass. Entries can be flexible (preferred weekdays
-- and a time window instead of one exact slot), carry their own text
-- consent, and expire after 60 days. A cancellation no longer books the
-- next person straight away: it OFFERS the spot (waitlist_offers) with a
-- one-tap claim link that expires, then the next person is offered.
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS waitlist_enabled BOOLEAN NOT NULL DEFAULT TRUE;
-- The waitlist is off for new businesses until the owner turns it on
-- (Calendar > Waitlist). Businesses that already had a booking page keep
-- the waitlist they had: the column was added above with TRUE for every
-- existing row, and only rows created from now on start FALSE.
ALTER TABLE calendar_settings ALTER COLUMN waitlist_enabled SET DEFAULT FALSE;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS waitlist_auto_fill BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE calendar_settings ADD COLUMN IF NOT EXISTS waitlist_offer_hours INT NOT NULL DEFAULT 2;
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS flexible BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS preferred_days INT[] NOT NULL DEFAULT '{}'::int[];
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS preferred_start_min INT;
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS preferred_end_min INT;
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS sms_consent_at TIMESTAMPTZ;
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '60 days');
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE waitlist_entries DROP CONSTRAINT IF EXISTS waitlist_entries_status_check;
ALTER TABLE waitlist_entries ADD CONSTRAINT waitlist_entries_status_check
  CHECK (status IN ('waiting', 'offered', 'promoted', 'fulfilled', 'cancelled', 'expired'));
CREATE INDEX IF NOT EXISTS idx_waitlist_entries_open
  ON waitlist_entries(workspace_id, service_id, status) WHERE status IN ('waiting', 'offered');
CREATE TABLE IF NOT EXISTS waitlist_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  entry_id UUID NOT NULL REFERENCES waitlist_entries(id) ON DELETE CASCADE,
  service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  start_min INT NOT NULL,
  end_min INT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claiming', 'claimed', 'expired', 'withdrawn', 'slot_gone')),
  source_booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL,
  claimed_booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL,
  offered_by TEXT NOT NULL DEFAULT 'auto',
  expires_at TIMESTAMPTZ NOT NULL,
  claimed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_waitlist_offers_open
  ON waitlist_offers(workspace_id, status, expires_at) WHERE status IN ('open', 'claiming');
CREATE INDEX IF NOT EXISTS idx_waitlist_offers_entry ON waitlist_offers(entry_id);

-- 1.0.6 iPhone polish: when this user was last shown Apple's App Store
-- rating window from the app (src/lib/ratingPrompt.js), so a reinstall does
-- not ask again sooner than 120 days. Additive.
ALTER TABLE users ADD COLUMN IF NOT EXISTS rating_prompted_at TIMESTAMPTZ;

-- ── Shops (1.0.6) ────────────────────────────────────────────────────────
-- One physical location, many independent Ivy businesses. A shop is a
-- shared public page (/shop/:slug) that lists its members together and lets
-- a visitor book any of them. Nothing is pooled: every booking lands in the
-- member's own workspace through that member's own public booking path.
-- The owner_workspace_id is the business that created the page; it is also
-- a member (role owner). Members join only by accepting an invite.
CREATE TABLE IF NOT EXISTS shops (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  tagline TEXT,
  description TEXT,
  address_label TEXT,
  city TEXT,
  region TEXT,
  country TEXT,
  lat NUMERIC(9,6),
  lng NUMERIC(9,6),
  phone TEXT,
  timezone TEXT,
  -- Opening hours in the calendar_settings.availability shape:
  -- {"0":[{"start":540,"end":1020}], ...} (0 = Sunday, minutes from midnight).
  hours JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Uploaded image URLs (Vercel Blob, under the owner workspace prefix).
  photos JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Short tags from the fixed list in api/_lib/shops.js (SHOP_AMENITIES).
  amenities JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- { firstAvailable, showPrices, showReviews, theme, bookingRulesNote }
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  -- Share link any Ivy business owner can use to join (hashed, 14 days).
  join_token_hash TEXT,
  join_token_expires_at TIMESTAMPTZ,
  page_views INT NOT NULL DEFAULT 0,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_shops_owner ON shops(owner_workspace_id);
CREATE INDEX IF NOT EXISTS idx_shops_slug ON shops(slug);
CREATE INDEX IF NOT EXISTS idx_shops_status ON shops(status) WHERE status = 'published';

-- Membership is explicit consent. workspace_id is NULL while an email
-- invite waits for someone who may not have an Ivy business yet; it is set
-- when the invite is accepted. A workspace can be in several shops (a pro
-- who works two locations) but only once per shop.
CREATE TABLE IF NOT EXISTS shop_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'invited'
    CHECK (status IN ('invited', 'active', 'declined', 'left', 'removed')),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  display_order INT NOT NULL DEFAULT 0,
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  title TEXT,
  bio TEXT,
  -- NULL = every bookable (non only_me, public) service; otherwise the
  -- member's own chosen list of service ids.
  visible_service_ids JSONB,
  invite_email TEXT,
  invite_token_hash TEXT,
  invite_expires_at TIMESTAMPTZ,
  invited_at TIMESTAMPTZ,
  joined_at TIMESTAMPTZ,
  left_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_members_unique ON shop_members(shop_id, workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shop_members_shop ON shop_members(shop_id, status, display_order);
CREATE INDEX IF NOT EXISTS idx_shop_members_ws ON shop_members(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_shop_members_token ON shop_members(invite_token_hash) WHERE invite_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shop_members_email ON shop_members(shop_id, LOWER(invite_email)) WHERE invite_email IS NOT NULL;

-- Which shop page a booking came through (counts only; the booking itself
-- belongs to the member's workspace like any other).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS shop_id UUID REFERENCES shops(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_bookings_shop ON bookings(shop_id, workspace_id) WHERE shop_id IS NOT NULL;

-- 1.0.6 one-tap rebook + client automations (birthday, "we'd love to see
-- you again"). bookings.booked_via = 'rebook' marks a booking made through a
-- signed rebook link (source stays 'client' so older counts are unchanged);
-- rebook_link_sent_at records the owner's last "Send rebook link" tap.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booked_via TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS rebook_link_sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_bookings_workspace_booked_via
  ON bookings(workspace_id, created_at DESC) WHERE booked_via IS NOT NULL;
-- Who made a booking that came in through the public booking page:
-- TRUE = the client's own signed-in account, FALSE = someone who only typed
-- the client's email. NULL = not made on the public page (the owner, the
-- client portal, an import) or made before this was recorded. A fee is
-- never charged to a card on file for a FALSE booking unless that card was
-- entered for this very booking (api/_lib/bookingFees.js): the page that
-- saved it is card_setup_session, or the deposit payment itself.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booker_verified BOOLEAN;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS card_setup_session TEXT;
-- One row per workspace per kind. OFF by default; the template counts as
-- approved when the owner saves it (template_approved_at).
CREATE TABLE IF NOT EXISTS client_automations (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('birthday', 'quiet')),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  template TEXT,
  channels JSONB NOT NULL DEFAULT '{"email": true, "sms": false}'::jsonb,
  quiet_days INT NOT NULL DEFAULT 42 CHECK (quiet_days BETWEEN 7 AND 365),
  template_approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, kind)
);
-- Sent ledger: the claim is the INSERT (unique per client, kind and period:
-- the year for birthdays, the send day for quiet check-ins), so two runs at
-- once can only send once. A failed send deletes its claim to retry later.
CREATE TABLE IF NOT EXISTS client_automation_sends (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('birthday', 'quiet')),
  period_key TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  emailed BOOLEAN NOT NULL DEFAULT FALSE,
  texted BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (workspace_id, client_id, kind, period_key)
);
CREATE INDEX IF NOT EXISTS idx_client_automation_sends_client
  ON client_automation_sends(workspace_id, client_id, claimed_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_automation_sends_workspace_sent
  ON client_automation_sends(workspace_id, sent_at DESC) WHERE sent_at IS NOT NULL;
-- 1.0.6 "Book-again link after a visit" (api/_lib/clientAutomations.js,
-- kind 'rebook'): a third client automation. rebook_delay is when the link
-- goes out after a visit is marked complete; enabled_at is when the switch
-- last went on (visits completed before that are never picked up). The
-- ledger row for a visit carries its booking (period_key is
-- '<booking id>:<occurrence date>', so each visit sends at most once).
ALTER TABLE client_automations DROP CONSTRAINT IF EXISTS client_automations_kind_check;
ALTER TABLE client_automations ADD CONSTRAINT client_automations_kind_check CHECK (kind IN ('birthday', 'quiet', 'rebook'));
ALTER TABLE client_automation_sends DROP CONSTRAINT IF EXISTS client_automation_sends_kind_check;
ALTER TABLE client_automation_sends ADD CONSTRAINT client_automation_sends_kind_check CHECK (kind IN ('birthday', 'quiet', 'rebook'));
ALTER TABLE client_automations ADD COLUMN IF NOT EXISTS rebook_delay TEXT NOT NULL DEFAULT 'next_morning';
ALTER TABLE client_automations DROP CONSTRAINT IF EXISTS client_automations_rebook_delay_check;
ALTER TABLE client_automations ADD CONSTRAINT client_automations_rebook_delay_check CHECK (rebook_delay IN ('2h', 'next_morning', '3d'));
ALTER TABLE client_automations ADD COLUMN IF NOT EXISTS enabled_at TIMESTAMPTZ;
ALTER TABLE client_automation_sends ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL;

-- 1.0.6 "We got your request" email to the client (api/_lib/bookingRequests.js):
-- set when it is claimed, so a request is acknowledged at most once.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_ack_sent_at TIMESTAMPTZ;

-- Fraud protection (1.0.7). A "risk hold" takes a business offline for
-- everyone (public booking / site / shop pages, every checkout, the owner
-- app) without touching its subscription state, so billing webhooks can
-- never lift it. Set by Stripe rejecting the connected account, or by an
-- admin from Admin > Risk. isWorkspaceActive() checks it first.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS risk_hold_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS risk_hold_reason TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS risk_hold_source TEXT;
-- Admin looked at the flags and is happy: hides it from the risk list
-- until something new is flagged after this time.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS risk_reviewed_at TIMESTAMPTZ;
-- Two-letter country the sign-up came from (from the network, when known).
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_country TEXT;
-- Why Stripe has the connected account disabled, as Stripe words it
-- (requirements.disabled_reason: rejected.fraud, under_review, ...).
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_disabled_reason TEXT;
-- Things worth a second look, one row each: a failed or blocked card
-- payment, Stripe rejecting or restricting an account, a hold placed or
-- lifted. Admin > Risk reads these; nothing else depends on them.
CREATE TABLE IF NOT EXISTS risk_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_risk_events_ws ON risk_events (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_risk_events_kind ON risk_events (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspaces_risk_hold ON workspaces (risk_hold_at) WHERE risk_hold_at IS NOT NULL;

-- Fraud protection 5 (1.0.7): card payment limits until Stripe verifies a
-- new business (api/_lib/newBusinessLimits.js).
-- 'unverified' = limits apply; 'verified' = lifted for good; NULL = an
-- account from before this rule that Stripe has not been asked about yet
-- (not limited).
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_identity_state TEXT;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_verified_at TIMESTAMPTZ;
-- The limits themselves, set in Admin > Risk. NULL = the built-in defaults.
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS new_business_limits JSONB;

-- What an account signed up as: 'owner' (runs a business) or 'client' (a
-- business's customer, client portal only). A client account is never
-- given a business by accident (api/_lib/accountKind.js). NULL = an
-- account from before this column that owns a business or helps at one.
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_role TEXT;
-- Accounts from before the column that own nothing and help nowhere are
-- client accounts: an owner always got a workspace at sign-up. Safe to run
-- again: every path that creates an account now sets the role itself.
UPDATE users u SET signup_role = 'client'
 WHERE u.signup_role IS NULL
   AND COALESCE(u.user_type, 'regular') = 'regular'
   AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.owner_id = u.id)
   AND NOT EXISTS (SELECT 1 FROM staff_members sm WHERE sm.user_id = u.id OR sm.revoked_user_id = u.id);
-- Exit interview answers (api/_lib/exitInterview.js): why an owner
-- cancelled or deleted their account. One row per cancellation. No name or
-- email is stored; workspace_id is cleared when the account is deleted, so
-- what remains is anonymous feedback.
CREATE TABLE IF NOT EXISTS exit_answers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('cancel', 'trial', 'delete')),
  channel TEXT NOT NULL CHECK (channel IN ('app', 'email')),
  cancel_ref TEXT,
  skipped BOOLEAN NOT NULL DEFAULT FALSE,
  reasons TEXT[] NOT NULL DEFAULT '{}',
  comment TEXT,
  months_with_ivy INTEGER,
  business_type TEXT,
  plan_source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_exit_answers_workspace ON exit_answers (workspace_id, source, cancel_ref);
CREATE INDEX IF NOT EXISTS idx_exit_answers_created ON exit_answers (created_at DESC);
-- 'trial' (a free trial that ran out) was added after the table first
-- shipped with two sources; this brings an existing table in line.
ALTER TABLE exit_answers DROP CONSTRAINT IF EXISTS exit_answers_source_check;
ALTER TABLE exit_answers ADD CONSTRAINT exit_answers_source_check CHECK (source IN ('cancel', 'trial', 'delete'));

-- The owner's switch for automatic review requests ("How was it?" after a
-- completed visit). NULL = on, which is how it always behaved; a time =
-- when the owner turned it off (api/_lib/reviewRequestSettings.js).
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS review_requests_off_at TIMESTAMPTZ;

-- Which screens an owner opens, per day (api/_lib/screenVisits.js). Screen
-- names only, from a fixed list; Admin > First week reads it to show where
-- new accounts stop. Removed with the account; pruned after 180 days.
CREATE TABLE IF NOT EXISTS screen_visits (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  screen TEXT NOT NULL,
  day DATE NOT NULL,
  visits INTEGER NOT NULL DEFAULT 1,
  first_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, screen, day)
);
CREATE INDEX IF NOT EXISTS idx_screen_visits_user_last ON screen_visits (user_id, last_at DESC);
CREATE INDEX IF NOT EXISTS idx_screen_visits_day ON screen_visits (day);

-- Unusual-activity watch (api/_lib/activityWatch.js). activity_reads is a
-- small counter per account (or per hashed network address) per hour:
-- how many different pages of data it read. activity_flags is one row per
-- subject per day once a count passes a line; Admin > Risk reads it.
-- activity_trust marks an account the operator has said is fine.
CREATE TABLE IF NOT EXISTS activity_reads (
  subject TEXT NOT NULL,
  bucket TIMESTAMPTZ NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subject, bucket)
);
CREATE INDEX IF NOT EXISTS idx_activity_reads_bucket ON activity_reads (bucket);
CREATE TABLE IF NOT EXISTS activity_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  flag_day DATE NOT NULL,
  peak_hour INTEGER NOT NULL DEFAULT 0,
  day_total INTEGER NOT NULL DEFAULT 0,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  slow_until TIMESTAMPTZ,
  slowed_at TIMESTAMPTZ,
  first_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT,
  UNIQUE (subject, kind, flag_day)
);
CREATE INDEX IF NOT EXISTS idx_activity_flags_recent ON activity_flags (first_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_flags_slow ON activity_flags (subject, slow_until) WHERE slow_until IS NOT NULL;
CREATE TABLE IF NOT EXISTS activity_trust (
  subject TEXT PRIMARY KEY,
  until TIMESTAMPTZ NOT NULL,
  by_email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Confirm-first sign-up (api/_lib/signupTicket.js). TRUE from the moment a
-- sign-up is taken until the link in the confirmation email is opened;
-- until then the account cannot be signed in to. Accounts from before this
-- (and from older iPhone app versions) are FALSE and unaffected.
ALTER TABLE users ADD COLUMN IF NOT EXISTS confirm_required BOOLEAN NOT NULL DEFAULT FALSE;
-- New sign-ups (Admin, api/_lib/signupLog.js). How long the sign-up form was
-- open before it was sent, in milliseconds; NULL when the app that sent it
-- does not say (older iPhone builds). And a count, per day and reason, of
-- sign-up attempts that were turned away. No personal details are kept for
-- those: only the number.
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_fill_ms INTEGER;
CREATE TABLE IF NOT EXISTS signup_refusals (
  day DATE NOT NULL,
  reason TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, reason)
);
-- Which inbox an address really delivers to, for the cap on how many
-- business accounts one inbox may open (api/_lib/emailCanonical.js): Gmail
-- dots and anything after a plus sign are dropped. Used for counting only.
-- Accounts from before this are filled in once, with the same rule.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_canonical TEXT;
CREATE INDEX IF NOT EXISTS idx_users_email_canonical ON users (email_canonical) WHERE email_canonical IS NOT NULL;
UPDATE users SET email_canonical =
  CASE WHEN split_part(lower(email), '@', 2) IN ('gmail.com', 'googlemail.com')
       THEN COALESCE(NULLIF(replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', ''), ''), split_part(split_part(lower(email), '@', 1), '+', 1)) || '@gmail.com'
       ELSE split_part(split_part(lower(email), '@', 1), '+', 1) || '@' || split_part(lower(email), '@', 2)
  END
 WHERE email_canonical IS NULL AND email LIKE '%@%';
-- Assistant checks (Admin, api/_lib/ivyEval.js): each run of the question
-- set against the real assistant, and what each answer was marked. The
-- questions are Ivy's own (api/_lib/ivyEvalCases.js) and the answers come
-- from a private workspace made for the check, so nothing here is a
-- customer's.
CREATE TABLE IF NOT EXISTS ivy_eval_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL,
  grader TEXT NOT NULL,
  grader_model TEXT NOT NULL,
  assistant_model TEXT,
  case_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_by TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ivy_eval_runs_started ON ivy_eval_runs (started_at DESC);
CREATE TABLE IF NOT EXISTS ivy_eval_results (
  run_id UUID NOT NULL REFERENCES ivy_eval_runs(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL,
  grp TEXT NOT NULL,
  status TEXT NOT NULL,
  passed BOOLEAN,
  expected_pass BOOLEAN,
  answer TEXT,
  answered_by TEXT,
  checks JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT,
  error TEXT,
  usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  judge_usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  assistant_model TEXT,
  latency_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (run_id, case_id)
);
-- Which business last texted a phone number. Every business texts from the
-- same shared numbers, so when a reply comes in the only way to know whose
-- conversation it belongs to is who texted that person last
-- (api/_lib/sms.js writes it, api/webhooks/twilio/sms.js reads it). One row
-- per business and number, so it stays small; only the last 10 digits of
-- the number are kept, the same key the reply is matched on.
CREATE TABLE IF NOT EXISTS sms_outbound_log (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  phone_last10 TEXT NOT NULL,
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, phone_last10)
);
CREATE INDEX IF NOT EXISTS idx_sms_outbound_log_phone ON sms_outbound_log (phone_last10, last_sent_at DESC);
-- Time tracking was retired (api/_lib/retired.js). A timer left running has
-- no screen to stop it from any more, so it is stopped here, once, with the
-- time it had run so far. Entries themselves are kept.
UPDATE time_entries SET
       ended_at = COALESCE(ended_at, NOW()),
       duration_seconds = COALESCE(duration_seconds, GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::int)),
       status = 'stopped', updated_at = NOW()
 WHERE status = 'running';

-- Scheduled jobs that go through every business take the least recently
-- checked first, so a run that runs out of time picks up where the last
-- one stopped instead of starting from the same businesses again.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS billing_reconciled_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS ivy_agent_ran_at TIMESTAMPTZ;
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS stripe_reconciled_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_workspaces_billing_reconciled ON workspaces(billing_reconciled_at NULLS FIRST) WHERE stripe_subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_ivy_agent_ran ON workspaces(ivy_agent_ran_at NULLS FIRST);
CREATE INDEX IF NOT EXISTS idx_finance_settings_stripe_reconciled ON finance_settings(stripe_reconciled_at NULLS FIRST);

-- The nightly clean-up removes rate limit rows by age; the only other
-- index starts with the key, so finding old rows meant reading the table.
CREATE INDEX IF NOT EXISTS idx_rate_limits_attempted_at ON rate_limits(attempted_at);
`;
