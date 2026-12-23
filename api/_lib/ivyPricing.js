// List prices per million tokens for the models Ivy may run on:
// [input, output, cache read, cache write]. Used only to estimate spend on
// the Readiness page from the tokens recorded in ivy_usage. Update when the
// provider's price list changes (last checked against it: 2026-11-16).
//
// Cache write is the ONE-HOUR rate (2x input). Ivy's shared instructions and
// tool list are cached for an hour and make up nearly all of what she
// writes; the small 5-minute write for the conversation so far is priced the
// same here, so the estimate leans slightly high rather than low.
export const MODEL_PRICES = {
  'claude-opus-5-5': [4, 20, 0.2, 8],
  'claude-opus-5': [5, 25, 0.5, 10],
  'claude-sonnet-5-5': [2, 10, 0.1, 4],
  'claude-sonnet-5': [2, 10, 0.2, 4],
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.2],
};

// What a token read from, or written to, the provider's cache costs next to
// one plain input token on the same model (from the table above). A model
// that is not in the table gets the dearest ratios in it, so an unknown
// model is never counted as cheaper than it is.
export function cacheWeights(model) {
  const p = MODEL_PRICES[model];
  if (!p || !(p[0] > 0)) return { read: 0.1, write: 2 };
  return { read: p[2] / p[0], write: p[3] / p[0] };
}

// Everything a set of ivy_usage rows cost, as one number in "plain input
// tokens": new input and replies count 1 for 1 (as the daily caps always
// counted them), and cached text counts at what it costs next to them.
// rows: [{ model, input_tokens, output_tokens, cache_read_tokens,
// cache_creation_tokens }].
export function costWeightedTokens(rows) {
  let total = 0;
  for (const r of rows || []) {
    const w = cacheWeights(r.model);
    total += Number(r.input_tokens || 0) + Number(r.output_tokens || 0)
      + Number(r.cache_read_tokens || 0) * w.read
      + Number(r.cache_creation_tokens || 0) * w.write;
  }
  return Math.round(total);
}
