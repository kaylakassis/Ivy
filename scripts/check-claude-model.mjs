// scripts/check-claude-model.mjs
//
// Keeps Ivy's FALLBACK model current.
//
// Ivy does not run on a hard-coded model: api/_lib/ivyModel.js asks the
// Models API for the newest model of its tier and uses that. The one
// model id still written in the code is IVY_DEFAULT_MODEL, the fallback
// used when that lookup fails. This script asks the same question the app
// asks (same rule: newestTierModel) and, when the answer is newer than the
// fallback, rewrites that one line. The workflow in
// .github/workflows/check-claude-model.yml then opens a pull request.
//
// (Until Oct 2026 the model was a constant, IVY_MODEL in api/_lib/ivy.js,
// and this script bumped it. The constant went away when the lookup became
// live; the script kept looking for it and failed every week.)
//
// Env:
//   ANTHROPIC_API_KEY  a key that can list models. Without it there is
//                      nothing to compare against: the script says so with
//                      a warning and exits 0, so a repository that has not
//                      set the secret does not get a red run every week.
//   GITHUB_OUTPUT      set by GitHub Actions; key=value lines are appended
//                      for the later steps.
//   IVY_MODEL_FILE     tests only: the file to read and rewrite.
//
// Outputs: current, latest, bumped (true/false), is_major_bump, reason.
//
// Exit codes:
//   0  ran cleanly (see `bumped`), or skipped for want of a key.
//   1  something is wrong and needs a person: the declaration could not be
//      found, the API refused the key, or no model of the tier is visible.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { newestTierModel } from '../api/_lib/ivyModel.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MODEL_FILE = path.join(here, '..', 'api', '_lib', 'ivyModel.js');

// The one line this script reads and rewrites.
const DECLARATION_RE = /^(export\s+const\s+IVY_DEFAULT_MODEL\s*=\s*)(['"])([^'"\n]+)\2/m;

class CheckError extends Error {}

// The fallback model id written in the source, or a CheckError that says
// what to fix. This is the step that failed silently for weeks.
export function readFallbackModel(source, file = 'api/_lib/ivyModel.js') {
  const m = DECLARATION_RE.exec(source || '');
  if (!m) {
    throw new CheckError(
      `Could not find "export const IVY_DEFAULT_MODEL = '...'" in ${file}. `
      + 'If the fallback model moved or changed shape, update DECLARATION_RE and DEFAULT_MODEL_FILE in scripts/check-claude-model.mjs.',
    );
  }
  return m[3];
}

// The source with only the model id on that line changed.
export function writeFallbackModel(source, id) {
  return source.replace(DECLARATION_RE, (_line, head, quote) => `${head}${quote}${id}${quote}`);
}

// What to do, given the fallback in the code and what the Models API lists.
export function decide(currentId, models) {
  const latest = newestTierModel(models);
  if (!latest) throw new CheckError('The Models API listed no model of Ivy\'s tier for this key.');
  if (latest.id === currentId) return { bump: false, latest: latest.id, reason: 'the fallback is already the newest' };
  const current = (models || []).find((m) => m?.id === currentId);
  // The fallback is listed and is not older: leave it (never move backwards).
  if (current && !(new Date(latest.created_at) > new Date(current.created_at))) {
    return { bump: false, latest: latest.id, reason: 'the fallback is not older than the newest listed' };
  }
  const major = (id) => (/^claude-[a-z]+-(\d+)/.exec(id || '') || [])[1] || null;
  const from = major(currentId), to = major(latest.id);
  return {
    bump: true,
    latest: latest.id,
    isMajorBump: from && to ? from !== to : 'unknown',
    reason: current ? 'a newer model of the tier is listed' : 'the fallback is no longer listed for this key',
  };
}

function output(key, value) {
  const line = `${key}=${value}`;
  console.log(line);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
}

async function listModels() {
  // Loaded here so the parts above can be imported (and tested) without it.
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic();
  const models = [];
  try {
    for await (const m of client.models.list({ limit: 100 })) models.push(m);
  } catch (err) {
    throw new CheckError(`The Models API request failed: ${err?.status ? `${err.status} ` : ''}${String(err?.message || err).slice(0, 200)}`);
  }
  return models;
}

export async function main() {
  const file = process.env.IVY_MODEL_FILE || DEFAULT_MODEL_FILE;
  const source = readFileSync(file, 'utf8');
  // Read the declaration first: a script that cannot find it is broken
  // whether or not a key is set, and should say so.
  const currentId = readFallbackModel(source, path.relative(process.cwd(), file) || file);
  output('current', currentId);

  if (!(process.env.ANTHROPIC_API_KEY || '').trim()) {
    console.log('::warning::ANTHROPIC_API_KEY is not set for this workflow, so there is nothing to compare the fallback model against. Add it as a repository secret (a key that can list models is enough) to turn this check on.');
    output('bumped', 'false');
    output('reason', 'skipped: no API key');
    return;
  }

  const verdict = decide(currentId, await listModels());
  output('latest', verdict.latest);
  output('reason', verdict.reason);
  if (!verdict.bump) { output('bumped', 'false'); return; }

  const updated = writeFallbackModel(source, verdict.latest);
  if (updated === source) throw new CheckError('The rewrite changed nothing. Refusing to report a bump.');
  writeFileSync(file, updated);
  output('is_major_bump', String(verdict.isMajorBump));
  output('bumped', 'true');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`::error::${err instanceof CheckError ? err.message : (err?.stack || String(err))}`);
    process.exit(1);
  });
}
