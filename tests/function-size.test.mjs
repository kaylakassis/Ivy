// Every file under api/ is deployed as its own function, packaged together
// with every file it can reach. One heavy import in a shared helper is
// therefore copied into every function. That is how production deploys came
// to take 40 minutes and then fail in December 2026: a crash-reporting
// library of 2,600 files, reachable from all ~450 functions.
//
// This traces each function with the same tool the host uses to decide what
// goes in the package (@vercel/nft) and fails when the functions grow past
// what a healthy deploy carries. If it fails, look at the package it names:
// import it only where it is used, or load it some lighter way.
//
// Run: node --import ./tests/bootstrap.mjs tests/function-size.test.mjs
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeFileTrace } from '@vercel/nft';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const base = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Measured when this was written: 180 files on average, 643 at most, and
// the biggest package shared by every function is 62 files. The limits
// leave room to grow without letting a library-in-every-function through:
// the one that broke deploys made the average 2,800, and a trial import of
// a 131-file SDK into a shared helper trips both limits.
const MAX_AVERAGE = 260;
const MAX_ONE = 1500;
const MAX_SHARED_PACKAGE = 100;   // files one package may add to (nearly) every function

// The host's rule: any .js under api/ is a function unless a folder or file
// in its path starts with "_" or ".".
const functions = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('_') || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else if (name.endsWith('.js')) functions.push(full);
  }
};
walk(path.join(base, 'api'));

console.log('\n[1] what each function carries');
const cache = Object.create(null);
let total = 0;
let largest = { n: 0, file: '' };
const inEvery = new Map();   // package -> { functions, files }
for (const file of functions) {
  // eslint-disable-next-line no-await-in-loop
  const { fileList } = await nodeFileTrace([file], { base, processCwd: base, cache });
  total += fileList.size;
  if (fileList.size > largest.n) largest = { n: fileList.size, file: path.relative(base, file) };
  const perPackage = new Map();
  for (const f of fileList) {
    const m = /^node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(f);
    if (m) perPackage.set(m[1], (perPackage.get(m[1]) || 0) + 1);
  }
  for (const [name, n] of perPackage) {
    const seen = inEvery.get(name) || { functions: 0, files: 0 };
    seen.functions += 1; seen.files = Math.max(seen.files, n);
    inEvery.set(name, seen);
  }
}
const average = Math.round(total / Math.max(functions.length, 1));
assert(functions.length > 400, `found the functions (${functions.length})`);
assert(average <= MAX_AVERAGE, `a function carries ${average} files on average (limit ${MAX_AVERAGE})`);
assert(largest.n <= MAX_ONE, `the largest carries ${largest.n} files: ${largest.file} (limit ${MAX_ONE})`);

console.log('\n[2] nothing heavy rides along in nearly every function');
const shared = [...inEvery.entries()]
  .filter(([, v]) => v.functions >= functions.length * 0.8)
  .sort((a, b) => b[1].files - a[1].files);
const heavy = shared.filter(([, v]) => v.files > MAX_SHARED_PACKAGE);
assert(heavy.length === 0, heavy.length
  ? `too heavy to be in every function: ${heavy.map(([n, v]) => `${n} (${v.files} files, in ${v.functions} functions)`).join('; ')}`
  : `the packages in nearly every function are all small (${shared.slice(0, 4).map(([n, v]) => `${n} ${v.files}`).join(', ') || 'none'}; limit ${MAX_SHARED_PACKAGE} files each)`);

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
