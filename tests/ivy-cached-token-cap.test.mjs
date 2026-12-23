// The assistant's daily limit sees cached text.
//
// The daily token limit counts input_tokens + output_tokens. The model
// reports text it has cached separately (cache writes and cache reads),
// and nearly everything the assistant sends is cached: her instructions,
// the conversation so far and any attachment in it. So in practice the
// limit counted replies and little else. A business could send a 3.5 MB
// attachment and keep asking about it all day: hundreds of thousands of
// tokens written to the cache and read back on every turn, none of it
// counted, and the limit that was widened to catch exactly that never
// tripped.
//
// A second limit now counts everything, cached text at what it costs
// next to a plain input token. The first limit and its number are
// unchanged, and an ordinary full day stays well under the second.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/ivy-cached-token-cap.test.mjs
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-real';
process.env.IVY_MODEL = 'claude-sonnet-5-5';
process.env.IVY_FALLBACK_MODEL = '';
// The platform-wide ceilings are not what [1]-[3] are about.
process.env.IVY_GLOBAL_DAILY_TOKEN_CAP = '999999999999';
process.env.IVY_GLOBAL_DAILY_REQUEST_CAP = '999999999999';
process.env.IVY_GLOBAL_DAILY_COST_TOKEN_CAP = '999999999999';
delete process.env.IVY_DAILY_COST_TOKEN_CAP;

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { generateReply, getDailyUsage, globalIvyCapStatus, globalIvyCeiling } from '../api/_lib/ivy.js';
import * as pricing from '../api/_lib/ivyPricing.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// The model provider: answers every call, and counts them.
let providerCalls = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!url.includes('/v1/messages')) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  providerCalls += 1;
  const body = init.body ? JSON.parse(init.body) : {};
  return new Response(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'All set.' }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 40, output_tokens: 12, cache_read_input_tokens: 25000, cache_creation_input_tokens: 300 } }),
  { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req' } });
};

const S = Date.now();
const made = [];
async function mkWorkspace(tag, usage) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`ivy-cachecap-${tag}-${S}@example.com`}, 'x', 'Owner', NOW()) RETURNING id`).rows[0].id;
  const w = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  made.push({ u, w });
  for (const row of [].concat(usage || [])) {
    await sql`INSERT INTO ivy_usage (workspace_id, day, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, request_count)
      VALUES (${w}, CURRENT_DATE, ${row.model || 'claude-sonnet-5-5'}, ${row.input || 0}, ${row.output || 0}, ${row.read || 0}, ${row.write || 0}, ${row.requests || 0})`;
  }
  return { userId: u, workspaceId: w };
}
const ask = (W) => generateReply('How was my week?', { workspaceId: W.workspaceId }, [], W.workspaceId, null, W.userId);

async function run() {
  try {
    await ensureSchemaApplied();
    const origErr = console.error; console.error = () => {};

    // Three attachments of about 875,000 tokens (3.5 MB of text) each,
    // written to the cache once and read back on five more turns each.
    const HEAVY = await mkWorkspace('heavy', { input: 1500, output: 9000, write: 3 * 875_000, read: 15 * 875_000, requests: 18 });
    // The busiest day normal use allows: all 80 messages, three model
    // calls each, the shared instructions re-written to the cache ten times.
    const FULL = await mkWorkspace('full', { input: 40_000, output: 60_000, read: 80 * 3 * 30_000, write: 10 * 25_000 + 80 * 1000, requests: 79 });
    const LIGHT = await mkWorkspace('light', { input: 300, output: 900, read: 3 * 26_000, write: 600, requests: 3 });

    console.log('\n[1] a day of very large attachments');
    let u = await getDailyUsage(HEAVY.workspaceId);
    assert(u.tokens === 10_500 && u.tokens < u.tokenCap, `the first limit still sees only new input and replies: ${u.tokens.toLocaleString()} of ${u.tokenCap.toLocaleString()}`);
    assert(u.costTokens === 10_500 + Math.round(15 * 875_000 * 0.05) + 3 * 875_000 * 2, `everything counted, cached text at its cost: ${Number(u.costTokens).toLocaleString()}`);
    assert(u.costTokenCap === 2_000_000 && u.costTokens >= u.costTokenCap, 'which is over the second limit (2,000,000)');
    providerCalls = 0;
    let r = await ask(HEAVY);
    assert(r?.error === 'daily-token-cap' && r.mode === 'mock', `the next message is answered with "today's quota is used" (${r?.error})`);
    assert(providerCalls === 0, 'and the model is not called, so nothing more is spent');
    assert(/today's AI quota/.test(r.text || '') && /attachments/.test(r.text || '') && !/[—–]/.test(r.text || '') && !/anthropic|claude/i.test(r.text || ''),
      `the owner is told why, in plain words ("${String(r.text || '').slice(0, 110)}...")`);

    console.log('\n[2] ordinary use is not affected');
    u = await getDailyUsage(FULL.workspaceId);
    assert(u.costTokens < u.costTokenCap * 0.75, `the busiest ordinary day (79 messages so far) comes to ${Number(u.costTokens).toLocaleString()}, well under the limit`);
    providerCalls = 0;
    r = await ask(FULL);
    assert(r?.error !== 'daily-token-cap' && providerCalls >= 1 && /All set/.test(r?.text || ''), `message 80 is answered by the model as usual (${r?.error || 'live'})`);
    r = await ask(FULL);
    assert(r?.error === 'daily-request-cap', 'and message 81 meets the 80-a-day limit, as before');
    u = await getDailyUsage(LIGHT.workspaceId);
    assert(u.costTokens === 1200 + 3900 + 1200 && u.requests === 3, `a light day: ${u.costTokens.toLocaleString()} counted`);
    r = await ask(LIGHT);
    assert(!r?.error && /All set/.test(r?.text || ''), 'answered as usual');
    u = await getDailyUsage(LIGHT.workspaceId);
    assert(u.requests === 4 && u.costTokens === 6300 + 52 + 1250 + 600, `and that turn's own cached text is added to the count (${u.costTokens.toLocaleString()})`);
    assert(u.tokenCap === 400_000 && u.requestCap === 80 && u.outputTokenCap === 400_000 && typeof u.monthAllowance === 'number', 'the figures the app already shows are unchanged');

    console.log('\n[3] the limit can be retuned without a deploy');
    process.env.IVY_DAILY_COST_TOKEN_CAP = '0';
    providerCalls = 0;
    r = await ask(HEAVY);
    assert((await getDailyUsage(HEAVY.workspaceId)).costTokenCap === 0 && r?.error !== 'daily-token-cap' && providerCalls >= 1, 'IVY_DAILY_COST_TOKEN_CAP=0 turns it off');
    process.env.IVY_DAILY_COST_TOKEN_CAP = '5000';
    r = await ask(LIGHT);
    assert(r?.error === 'daily-token-cap', 'a lower number takes effect at once');
    process.env.IVY_DAILY_COST_TOKEN_CAP = 'not a number';
    assert((await getDailyUsage(LIGHT.workspaceId)).costTokenCap === 0, 'a value that is not a number turns it off rather than blocking everyone');
    delete process.env.IVY_DAILY_COST_TOKEN_CAP;

    console.log('\n[4] how cached text is weighted');
    const w = pricing.cacheWeights ? pricing.cacheWeights('claude-sonnet-5-5') : {};
    assert(w.read === 0.05 && w.write === 2, 'on the default model a cached read counts 1/20 of a token and a cache write 2 (the price list)');
    const unknown = pricing.cacheWeights ? pricing.cacheWeights('some-future-model') : {};
    assert(unknown.read === 0.1 && unknown.write === 2, 'a model not in the price list is never counted as cheaper than the dearest one');
    const mixed = pricing.costWeightedTokens ? pricing.costWeightedTokens([
      { model: 'claude-sonnet-5-5', input_tokens: 100, output_tokens: 50, cache_read_tokens: 1000, cache_creation_tokens: 10 },
      { model: 'claude-opus-5', input_tokens: '7', output_tokens: 3, cache_read_tokens: '1000', cache_creation_tokens: 0 },
      { model: 'claude-haiku-5-5' },
    ]) : null;
    assert(mixed === 150 + 50 + 20 + 10 + 100, `each model's rows use that model's prices, and the figures the database returns as text are read as numbers (${mixed})`);
    assert(pricing.costWeightedTokens && pricing.costWeightedTokens([]) === 0 && pricing.costWeightedTokens(null) === 0, 'nothing used counts as nothing');
    const TWO = await mkWorkspace('two', [{ model: 'claude-sonnet-5-5', read: 1_000_000, requests: 1 }, { model: 'claude-opus-5', read: 1_000_000, output: 10, requests: 1 }]);
    u = await getDailyUsage(TWO.workspaceId);
    assert(u.costTokens === 50_000 + 100_000 + 10 && u.requests === 2 && u.tokens === 10, 'a business that used two models in a day is added up across both');

    console.log('\n[5] the platform-wide ceiling');
    // (Read fresh in this process a minute ago at most; the seeds above were in place before the first read.)
    let g = await globalIvyCapStatus();
    assert(g.capped === false && Number(g.costTokens) >= 5_916_750 + 1_120_000 + 6_300, `with every ceiling out of reach nothing is capped, and cached text is in today's total (${Number(g.costTokens).toLocaleString()})`);
    assert(Number(g.tokens) < Number(g.costTokens) / 10, 'while the existing "counted tokens" figure still leaves cached text out');
    process.env.IVY_GLOBAL_DAILY_COST_TOKEN_CAP = '1000000';
    g = await globalIvyCapStatus();
    assert(g.capped === true && g.costTokenCapped === true && g.tokenCapped === false && g.requestCapped === false, 'a day of cached text over the new ceiling trips it, on its own');
    const c = await globalIvyCeiling();
    assert(c.costTokenCap === 1_000_000 && c.costTokenCapSet === true && c.tokenCap === 999999999999, 'the operator page is given the new ceiling alongside the two it already had');
    process.env.IVY_GLOBAL_DAILY_COST_TOKEN_CAP = '0';
    g = await globalIvyCapStatus();
    assert(g.capped === false, '0 turns the new ceiling off');
    delete process.env.IVY_GLOBAL_DAILY_COST_TOKEN_CAP;
    g = await globalIvyCapStatus();
    assert(g.capped === false && (await globalIvyCeiling()).costTokenCap === 60_000_000 && (await globalIvyCeiling()).costTokenCapSet === false, 'left unset it is 60,000,000, far above this');
    process.env.IVY_GLOBAL_DAILY_TOKEN_CAP = '1';
    g = await globalIvyCapStatus();
    assert(g.capped === true && g.tokenCapped === true, 'the existing token ceiling works exactly as it did');

    console.error = origErr;
  } catch (err) {
    console.log('Fatal:', err.message, err.stack);
    fail++;
  } finally {
    for (const { u, w } of made) {
      await sql`DELETE FROM ivy_usage WHERE workspace_id = ${w}`.catch(() => {});
      await sql`DELETE FROM workspaces WHERE id = ${w}`.catch(() => {});
      await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
    }
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run();
