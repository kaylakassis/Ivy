// The weekly check of the packages the live site uses against the public
// list of known security issues (.github/workflows/dependency-audit.yml).
//
// Fails on any high or critical issue, except the ones written down below
// with the reason they are accepted. An accepted issue is named one by one:
// a NEW issue in the same package is not covered and fails the run, so
// accepting something once never hides what comes later.
//
//   node scripts/audit-production.mjs            (asks npm)
//   node scripts/audit-production.mjs report.json   (reads a saved report)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// The page router, react-router 6. These are fixed only in version 7, a
// rewrite-sized upgrade. What each means for Ivy:
export const ACCEPTED = {
  'GHSA-wrjc-x8rr-h8h6': 'Sending someone to another site through a backslash in a link. Ivy checks every address that comes from outside before the router sees it (src/lib/safeHref.js safeInternalPath, tests/safe-next.test.mjs).',
  'GHSA-7m2v-44vx-v55w': 'The same through a tab character in redirect(). Ivy does not use redirect(), and safeInternalPath refuses tab characters.',
  'GHSA-337j-9hxr-rhxg': 'Only when pages are rendered on the server and "hydrated". Ivy is not built that way.',
  'GHSA-x8j4-g9rr-8j87': 'A very long crafted address can make route matching slow. It runs in the visitor\'s own browser tab, never on the server, so the worst case is that their own tab hangs.',
};

const idOf = (url) => (/GHSA-[a-z0-9-]+/i.exec(String(url || '')) || [''])[0];
const RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

// { failing: [{ package, id, severity, title }], accepted: [...], lower: n }
export function judge(report) {
  const failing = []; const accepted = []; let lower = 0;
  const seen = new Set();
  for (const [name, v] of Object.entries(report?.vulnerabilities || {})) {
    for (const via of v.via || []) {
      if (typeof via === 'string') continue; // "through another package": that package is listed itself
      const id = idOf(via.url);
      const key = `${name}|${id || via.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const item = { package: name, id: id || null, severity: via.severity || v.severity, title: String(via.title || '').slice(0, 140) };
      if (id && ACCEPTED[id]) { accepted.push({ ...item, why: ACCEPTED[id] }); continue; }
      if ((RANK[item.severity] ?? 3) >= RANK.high) failing.push(item); else lower++;
    }
  }
  return { failing, accepted, lower };
}

function readReport(file) {
  if (file) return JSON.parse(readFileSync(file, 'utf8'));
  let out;
  // npm audit exits non-zero when it finds anything; the report is still on stdout.
  try { out = execFileSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }); }
  catch (e) { out = e.stdout; }
  const report = JSON.parse(out || '{}');
  if (!report.vulnerabilities || !report.metadata) throw new Error('npm did not return an audit report.');
  return report;
}

function main() {
  const { failing, accepted, lower } = judge(readReport(process.argv[2]));
  for (const a of accepted) console.log(`accepted  ${a.package}  ${a.id}  ${a.title}\n          ${a.why}`);
  if (lower) console.log(`${lower} lower-severity ${lower === 1 ? 'issue' : 'issues'} not shown (run "npm audit --omit=dev" to see ${lower === 1 ? 'it' : 'them'}).`);
  if (!failing.length) { console.log('\nNo high or critical issues in the packages the live site uses.'); return; }
  for (const f of failing) console.log(`FAIL  ${f.package}  ${f.severity}  ${f.id || ''}  ${f.title}`);
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=Packages with known security issues::${failing.map((f) => `${f.package} (${f.severity})`).join(', ')}. Usually fixed by "npm audit fix", then the tests, then a deploy.`);
  }
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
