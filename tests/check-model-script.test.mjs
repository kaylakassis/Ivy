// The weekly job that keeps Ivy's fallback model current.
//
// The job failed every Monday for weeks: it looked for a constant
// (IVY_MODEL in api/_lib/ivy.js) that was removed when Ivy started picking
// its model live. It now looks after the one model id still written in the
// code, the fallback in api/_lib/ivyModel.js.
//
//   [1] the script finds the fallback in the real file (the step that broke)
//   [2] if the declaration ever moves, the error says what to update
//   [3] the rule: newest of Ivy's tier by release date, never backwards
//   [4] the rewrite changes that one line and nothing else
//   [5] the live lookup in the app uses the same rule
//   [6] end to end against a stand-in Models API: outputs, the rewritten
//       file, and a second run that finds nothing to do
//   [7] no API key: a warning and a pass, nothing changed
//   [8] a refused key or an empty list fails loudly
//   [9] the workflow installs what the script needs and reads its outputs
//
// Run: node --import ./tests/bootstrap.mjs ./tests/check-model-script.test.mjs
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFallbackModel, writeFallbackModel, decide, DEFAULT_MODEL_FILE } from '../scripts/check-claude-model.mjs';
import { resolveIvyModel, resetIvyModelCache, newestTierModel, IVY_DEFAULT_MODEL } from '../api/_lib/ivyModel.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(root, 'scripts', 'check-claude-model.mjs');
const model = (id, created) => ({ type: 'model', id, display_name: id, created_at: `${created}T00:00:00Z` });
const throwsWith = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };

// A list like the Models API gives: several tiers, newest first.
const LISTED = [
  model('claude-fable-9-1', '2031-03-01'),
  model('claude-opus-9-2', '2031-02-01'),
  model('claude-sonnet-9-1', '2031-01-15'),
  model('claude-haiku-9-1', '2031-01-10'),
  model('claude-sonnet-9', '2030-06-01'),
  model('claude-sonnet-8-5', '2029-11-01'),
];

async function run() {
  console.log('\n[1] the script finds the fallback in the real file');
  const real = readFileSync(DEFAULT_MODEL_FILE, 'utf8');
  let found = null;
  try { found = readFallbackModel(real); } catch (e) { found = `threw: ${e.message}`; }
  assert(found === IVY_DEFAULT_MODEL && /^claude-sonnet-\d/.test(found), `it reads "${found}", the fallback the app uses ("${IVY_DEFAULT_MODEL}")`);
  assert(path.relative(root, DEFAULT_MODEL_FILE) === path.join('api', '_lib', 'ivyModel.js') && existsSync(DEFAULT_MODEL_FILE), 'from api/_lib/ivyModel.js, where the model is decided');
  assert(!/const\s+IVY_MODEL\s*=/.test(readFileSync(path.join(root, 'api', '_lib', 'ivy.js'), 'utf8')), '(the constant the old script looked for is gone from api/_lib/ivy.js)');

  console.log('\n[2] if the declaration moves');
  assert(throwsWith(() => readFallbackModel('const somethingElse = 1;\n', 'api/_lib/ivyModel.js'), /IVY_DEFAULT_MODEL.*api\/_lib\/ivyModel\.js.*update DECLARATION_RE/s), 'the error names the declaration, the file and what to update in the script');
  assert(throwsWith(() => readFallbackModel(''), /Could not find/), 'an empty file is the same error, not a crash');

  console.log('\n[3] the rule');
  let d = decide('claude-sonnet-9', LISTED);
  assert(d.bump === true && d.latest === 'claude-sonnet-9-1', `a newer model of the tier is proposed (${d.latest})`);
  assert(d.isMajorBump === false, 'within the same major version it is not flagged as a major change');
  d = decide('claude-sonnet-8-5', LISTED);
  assert(d.bump === true && d.latest === 'claude-sonnet-9-1' && d.isMajorBump === true, 'across a major version it is flagged');
  d = decide('claude-sonnet-9-1', LISTED);
  assert(d.bump === false && d.latest === 'claude-sonnet-9-1', 'already the newest: nothing to do');
  assert(newestTierModel(LISTED)?.id === 'claude-sonnet-9-1', 'newer models of other tiers are never chosen');
  d = decide('claude-sonnet-9-1', [...LISTED, model('claude-sonnet-9-1-20310115', '2031-01-15')]);
  assert(d.bump === false, 'a dated copy of the same release is not "newer"');
  d = decide('claude-sonnet-9-1', LISTED.filter((m) => m.id !== 'claude-sonnet-9-1').concat(model('claude-sonnet-9-1', '2031-01-15')).reverse());
  assert(d.bump === false, 'the order of the list does not matter');
  d = decide('claude-sonnet-7', LISTED);
  assert(d.bump === true && /no longer listed/.test(d.reason), 'a fallback the key can no longer see is replaced');
  d = decide('claude-sonnet-10', [...LISTED, model('claude-sonnet-10', '2032-01-01')].filter((m) => m.id !== 'claude-sonnet-9-1').concat(model('claude-sonnet-9-1', '2032-01-01')));
  assert(d.bump === false, 'it never moves backwards to a model that is not newer');
  assert(throwsWith(() => decide('claude-sonnet-9', LISTED.filter((m) => !/sonnet/.test(m.id))), /no model of Ivy's tier/), 'no model of the tier listed is an error, not a silent pass');
  assert(throwsWith(() => decide('claude-sonnet-9', []), /no model of Ivy's tier/), 'so is an empty list');

  console.log('\n[4] the rewrite');
  const rewritten = writeFallbackModel(real, 'claude-sonnet-9-1');
  const before = real.split('\n'), after = rewritten.split('\n');
  const changed = before.map((l, i) => (l === after[i] ? null : i)).filter((i) => i !== null);
  assert(before.length === after.length && changed.length === 1, `exactly one line changes (${changed.length})`);
  assert(after[changed[0]] === "export const IVY_DEFAULT_MODEL = 'claude-sonnet-9-1';", `and it reads: ${after[changed[0]]}`);
  assert(readFallbackModel(rewritten) === 'claude-sonnet-9-1', 'which the script reads back');
  assert(writeFallbackModel('export const IVY_DEFAULT_MODEL = "a";', 'b') === 'export const IVY_DEFAULT_MODEL = "b";', 'the quote style is kept');

  console.log('\n[5] the live lookup uses the same rule');
  delete process.env.IVY_MODEL;
  const clientOf = (list) => ({ models: { list: () => ({ async* [Symbol.asyncIterator]() { yield* list; } }) } });
  resetIvyModelCache();
  assert(await resolveIvyModel(clientOf(LISTED)) === 'claude-sonnet-9-1', 'the app picks what the weekly check would propose');
  resetIvyModelCache();
  assert(await resolveIvyModel(clientOf(LISTED.filter((m) => !/sonnet/.test(m.id)))) === IVY_DEFAULT_MODEL, 'with no model of the tier listed it uses the fallback');
  resetIvyModelCache();
  const origErr = console.error; console.error = () => {};
  const broken = { models: { list: () => { throw new Error('down'); } } };
  const viaBroken = await resolveIvyModel(broken);
  console.error = origErr;
  assert(viaBroken === IVY_DEFAULT_MODEL, 'and when the lookup fails');
  resetIvyModelCache();
  assert(await resolveIvyModel(null) === IVY_DEFAULT_MODEL, 'and with no client at all');
  process.env.IVY_MODEL = 'claude-pinned-1';
  assert(await resolveIvyModel(clientOf(LISTED)) === 'claude-pinned-1', 'a pinned model still wins over everything');
  delete process.env.IVY_MODEL;
  resetIvyModelCache();

  console.log('\n[6] end to end against a stand-in Models API');
  const asked = [];
  let mode = 'ok';
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    asked.push({ path: url.pathname, after: url.searchParams.get('after_id'), key: req.headers['x-api-key'] });
    res.setHeader('content-type', 'application/json');
    if (mode === 'refuse') { res.statusCode = 401; return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })); }
    const all = mode === 'empty' ? LISTED.filter((m) => !/sonnet/.test(m.id)) : LISTED;
    // Two pages, so the script has to follow the list to its end: the
    // newest of the tier is on the second page.
    const firstPage = [all[0], all[1]], rest = all.slice(2);
    const page = url.searchParams.get('after_id') ? rest : firstPage;
    res.end(JSON.stringify({ data: page, has_more: page === firstPage && rest.length > 0, first_id: page[0]?.id ?? null, last_id: page.at(-1)?.id ?? null }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(path.join(tmpdir(), 'ivy-model-check-'));
  try {
    const file = path.join(dir, 'ivyModel.js');
    const outFile = path.join(dir, 'github-output.txt');
    const start = real.replace(/IVY_DEFAULT_MODEL = '[^']+'/, "IVY_DEFAULT_MODEL = 'claude-sonnet-9'");
    writeFileSync(file, start);
    // Not spawnSync: the stand-in server runs in this process and has to
    // stay free to answer while the script runs.
    const go = (env = {}) => new Promise((resolve) => {
      writeFileSync(outFile, '');
      const child = spawn(process.execPath, [SCRIPT], {
        cwd: root, timeout: 60000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME || dir, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'test-key-not-real',
          IVY_MODEL_FILE: file, GITHUB_OUTPUT: outFile, ...env },
      });
      let text = '';
      child.stdout.on('data', (c) => { text += c; });
      child.stderr.on('data', (c) => { text += c; });
      child.on('close', (status) => {
        const outputs = Object.fromEntries(readFileSync(outFile, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
        resolve({ status, text, outputs });
      });
    });
    let r = await go();
    assert(r.status === 0, `the script exits cleanly (${r.status}${r.status ? `: ${r.text.trim().slice(-200)}` : ''})`);
    assert(r.outputs.current === 'claude-sonnet-9' && r.outputs.latest === 'claude-sonnet-9-1' && r.outputs.bumped === 'true' && r.outputs.is_major_bump === 'false',
      `the workflow is told what changed (${JSON.stringify(r.outputs)})`);
    assert(asked.length === 2 && asked.every((a) => a.path === '/v1/models' && a.key === 'test-key-not-real') && asked[1].after === LISTED[1].id, `it read the whole list, both pages (${asked.length} requests)`);
    const nowFile = readFileSync(file, 'utf8');
    assert(nowFile === start.replace("'claude-sonnet-9'", "'claude-sonnet-9-1'") && readFallbackModel(nowFile) === 'claude-sonnet-9-1', 'the file has the new fallback and no other change');
    r = await go();
    assert(r.status === 0 && r.outputs.bumped === 'false' && r.outputs.current === 'claude-sonnet-9-1' && readFileSync(file, 'utf8') === nowFile, 'a second run finds nothing to do and leaves the file alone');

    console.log('\n[7] no API key');
    writeFileSync(file, start);
    asked.length = 0;
    for (const [label, env] of [['unset', { ANTHROPIC_API_KEY: undefined }], ['empty, as an unset repository secret arrives', { ANTHROPIC_API_KEY: '' }]]) {
      r = await go(env);
      assert(r.status === 0 && r.outputs.bumped === 'false' && /::warning::.*ANTHROPIC_API_KEY.*repository secret/.test(r.text) && r.outputs.current === 'claude-sonnet-9',
        `${label}: a warning and a pass, not a red run (exit ${r.status})`);
    }
    assert(asked.length === 0 && readFileSync(file, 'utf8') === start, 'nothing is asked and nothing is changed');
    writeFileSync(file, 'export const SOMETHING_ELSE = 1;\n');
    r = await go({ ANTHROPIC_API_KEY: '' });
    assert(r.status === 1 && /::error::Could not find/.test(r.text), `but a declaration that cannot be found still fails, key or no key (exit ${r.status})`);

    console.log('\n[8] a refused key, or nothing of the tier listed');
    writeFileSync(file, start);
    mode = 'refuse';
    r = await go();
    assert(r.status === 1 && /::error::The Models API request failed: 401/.test(r.text) && readFileSync(file, 'utf8') === start, `a refused key fails the run with the reason (exit ${r.status})`);
    assert(!/test-key-not-real/.test(r.text), 'without printing the key');
    mode = 'empty';
    r = await go();
    assert(r.status === 1 && /::error::The Models API listed no model of Ivy's tier/.test(r.text) && readFileSync(file, 'utf8') === start, `no model of the tier fails the run (exit ${r.status})`);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n[9] the workflow');
  const wf = readFileSync(path.join(root, '.github', 'workflows', 'check-claude-model.yml'), 'utf8');
  const at = (s) => wf.indexOf(s);
  assert(at('npm ci') > 0 && at('npm ci') < at('node scripts/check-claude-model.mjs'), 'installs dependencies before running the script (it lists models with the SDK)');
  assert(/ANTHROPIC_API_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/.test(wf), 'passes the repository secret');
  assert(/if: steps\.check\.outputs\.bumped == 'true'/.test(wf) && /id: check/.test(wf), 'opens a pull request only when the script reports a bump');
  for (const key of ['current', 'latest', 'is_major_bump', 'reason']) assert(wf.includes(`steps.check.outputs.${key}`), `uses the "${key}" output the script writes`);
  assert(!/api\/_lib\/ivy\.js/.test(wf) && /api\/_lib\/ivyModel\.js/.test(wf), 'and its text points at the file that is actually changed');

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
