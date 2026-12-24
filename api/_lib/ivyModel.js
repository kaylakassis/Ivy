// Which Claude model Ivy runs on - resolved live, not hard-coded.
//
// Order of precedence:
//   1. IVY_MODEL env var, when set: an explicit pin (e.g. to hold a version
//      while testing). Nothing else runs.
//   2. The newest Sonnet-family model the account can see, from the Models
//      API (GET /v1/models, sorted by created_at). Cached in memory for six
//      hours per serverless instance, so the lookup costs nothing per chat.
//   3. IVY_DEFAULT_MODEL, if the lookup fails or there is no client. A
//      weekly job (.github/workflows/check-claude-model.yml) opens a pull
//      request when a newer model of the tier exists, so this fallback does
//      not go stale. Keep the declaration on one line: that job rewrites it.
//
// Sonnet is the tier Ivy runs on (owner decision, Oct 2026: the quality is
// close to Opus for an assistant that reads live data and runs tools, at
// well under half the cost, which is what makes 600 messages a month per
// workspace sustainable). There is no fallback model unless IVY_FALLBACK_MODEL
// names one; retries cover transient failures. The
// Fable/Mythos tier is deliberately excluded (different API behaviour and
// pricing) - opt in with IVY_MODEL.
export const IVY_DEFAULT_MODEL = 'claude-sonnet-5-5';

const TTL_MS = 6 * 60 * 60 * 1000;
let cached = null; // { id, at }
let inflight = null;

const TIER = /^claude-sonnet-\d/;

// The newest model of Ivy's tier in a list from the Models API, or null.
// One rule, used by the live lookup below and by the weekly check that
// keeps IVY_DEFAULT_MODEL current (scripts/check-claude-model.mjs), so the
// two cannot drift apart.
export function newestTierModel(models) {
  let best = null;
  for (const m of models || []) {
    if (!m || typeof m.id !== 'string' || !TIER.test(m.id)) continue;
    if (!best || new Date(m.created_at) > new Date(best.created_at)) best = m;
  }
  return best;
}

export async function resolveIvyModel(client) {
  const pinned = (process.env.IVY_MODEL || '').trim();
  if (pinned) return pinned;
  if (cached && Date.now() - cached.at < TTL_MS) return cached.id;
  if (!client) return cached?.id || IVY_DEFAULT_MODEL;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const seen = [];
      for await (const m of client.models.list({ limit: 100 })) seen.push(m);
      const id = newestTierModel(seen)?.id || IVY_DEFAULT_MODEL;
      cached = { id, at: Date.now() };
      return id;
    } catch (err) {
      console.error('[ivy] model lookup failed, using default:', err?.message || err);
      cached = { id: IVY_DEFAULT_MODEL, at: Date.now() };
      return IVY_DEFAULT_MODEL;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// For tests / ops: forget the cached answer.
export function resetIvyModelCache() { cached = null; inflight = null; }
