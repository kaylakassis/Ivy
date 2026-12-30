// The script Xcode Cloud runs before every iPhone build
// (ios/App/ci_scripts/ci_post_clone.sh).
//
// Every iPhone build failed from 23 Dec 2026 with "ci_post_clone.sh script
// failed (exited with code 134)": Node installed through Homebrew was
// killed as it started. Nothing in this repository had changed, and
// nothing here would have caught it, because the script only ever runs on
// Apple's machines. This keeps the parts that can be checked anywhere
// from drifting:
//
//   [1] Node comes from nodejs.org, pinned and checked, and is the major
//       version package.json asks for
//   [2] each step fails with its own exit code, and the header says which
//   [3] it still does the same work as `npm run ios:sync`
//   [4] the script is valid shell
//
// Reads files only. Run with:
//   node --import ./tests/bootstrap.mjs ./tests/ios-build-script.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'ios', 'App', 'ci_scripts', 'ci_post_clone.sh');
const src = fs.readFileSync(file, 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// The script without its comments: what actually runs.
const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

console.log('\n[1] where Node comes from');
const version = code.match(/^NODE_VERSION=(\d+)\.(\d+)\.(\d+)$/m);
assert(!!version, `one exact Node version is pinned (${version ? version[0] : 'none'})`);
const wanted = String(pkg.engines?.node || '').match(/^(\d+)/)?.[1];
assert(!!wanted && version?.[1] === wanted, `it is the major version package.json asks for (${wanted}.x)`);
for (const key of ['NODE_SHA256_DARWIN_ARM64', 'NODE_SHA256_DARWIN_X64']) {
  const m = code.match(new RegExp(`^${key}=([0-9a-f]+)$`, 'm'));
  assert(!!m && m[1].length === 64, `${key} is a full sha256`);
}
assert(/https:\/\/nodejs\.org\/dist\/v\$NODE_VERSION\//.test(code), 'the download is the official build for that version');
const mismatch = code.indexOf('checksum mismatch');
const unpack = code.indexOf('tar -xzf');
assert(mismatch > 0 && unpack > mismatch, 'the checksum is compared before anything is unpacked or run');
const firstBrewNode = code.indexOf('brew install node');
assert(firstBrewNode > code.indexOf('install_official_node ||'), 'Homebrew is only the fallback when the download fails');
assert(!/^\s*brew install node@\d+\s*$/m.test(code), 'Homebrew\'s Node is never installed without a failure message to go with it');
assert(/node --version \|\| fail /.test(code), 'Node is started once before anything depends on it');

console.log('\n[2] each step has its own exit code');
const fails = [...code.matchAll(/fail "([^"]+)" (\d+)/g)].map((m) => ({ what: m[1], code: Number(m[2]) }));
const codes = [...new Set(fails.map((f) => f.code))].sort((a, b) => a - b);
assert(codes.join(',') === '21,22,23,24,25,26,27,28', `the steps exit with 21 to 28 (${codes.join(',')})`);
assert(codes.every((c) => new RegExp(`^#\\s+${c}\\s+\\S`, 'm').test(src)), 'every code is explained in the header');
assert(codes.every((c) => c > 2 && c < 126), 'none collides with the codes a shell uses for its own errors or for a crash');
assert(/^set -e$/m.test(code), 'a command outside those steps still stops the script');

console.log('\n[3] the same work as npm run ios:sync');
assert(pkg.scripts['ios:sync'] === 'npm run ios:check && vite build && npx cap sync ios', 'ios:sync is still: env check, vite build, cap sync');
const order = ['npm ci', 'npm run ios:check', 'npx vite build', 'npx cap sync ios'].map((s) => code.indexOf(s));
assert(order.every((i) => i > 0) && order.every((i, k) => k === 0 || i > order[k - 1]), 'the script runs npm ci, then those three steps in that order');
assert(/cd "\$CI_PRIMARY_REPOSITORY_PATH"/.test(code) && code.indexOf('cd "$CI_PRIMARY_REPOSITORY_PATH"') < code.indexOf('npm ci'), 'from the repository root');
assert(/GIT_CONFIG_GLOBAL=\/dev\/null/.test(code) && /-u https_proxy/.test(code), 'the build steps still run without the machine\'s leftover proxy settings');

console.log('\n[4] valid shell');
assert((fs.statSync(file).mode & 0o111) !== 0, 'the script is executable');
assert(src.startsWith('#!/bin/sh\n'), 'it starts with #!/bin/sh');
const check = spawnSync('sh', ['-n', file], { encoding: 'utf8' });
assert(check.status === 0, `sh accepts it (${(check.stderr || '').trim() || 'no errors'})`);
assert(!/[\u2013\u2014]/.test(src), 'no em or en dashes');

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
