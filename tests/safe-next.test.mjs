// "Where to go next" addresses that come from outside the app (the ?next=
// on the sign-in page, a link inside a notification) may only lead somewhere
// inside Ivy. A sign-in link must never be usable to land someone on another
// website.
//
// Run: node ./tests/safe-next.test.mjs
import { readFileSync } from 'node:fs';
import { safeInternalPath } from '../src/lib/safeHref.js';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const refused = (list) => list.every((v) => safeInternalPath(v) === null);

console.log('\n[1] what is let through');
const inside = ['/', '/dashboard', '/me/programs', '/clients?import=1', '/helper/accept?t=abc123', '/calendar#today', '/shop/maple-studio/join', '/book/maple-studio?service=deep-tissue&when=tomorrow'];
assert(inside.every((v) => safeInternalPath(v) === v), 'ordinary places inside Ivy, with their questions and anchors, are let through unchanged');

console.log('\n[2] what is refused');
assert(refused(['https://evil.example', 'http://evil.example/x', '//evil.example', 'evil.example', 'www.evil.example/path']), 'another website, however it is written');
assert(refused(['/\\evil.example', '/\\/evil.example', '\\\\evil.example', '/ok/..\\evil', '/\\\\evil.example/a']), 'a backslash, which browsers read as a slash ("/\\evil.example" is another website)');
assert(refused(['/\t/evil.example', '/\n/evil.example', '/\r/evil.example', '/a\u0000b', '/a\u007fb', '\t/dashboard']), 'tabs, line breaks and other invisible characters, which browsers quietly drop');
assert(refused(['javascript:alert(1)', 'data:text/html,x', 'mailto:someone@example.com', '/x:y', '/redirect?to=https://evil.example']), 'anything with a scheme or a colon in it');
assert(refused(['', ' ', 'dashboard', '?next=/', '#x', null, undefined, 42, {}, ['/'], `/${'a'.repeat(2001)}`]), 'empty, relative, non-text or absurdly long values');
// Whatever is let through must still be on this site once the browser's own rules are applied.
const fuzz = [];
for (const a of ['/', '\\', '\t', '%5C', '%2F', '.', '@', ':']) for (const b of ['/', '\\', '\t', '%5C', '%2F', '.', '@', ':']) for (const c of ['evil.example', '/evil.example', '\\evil.example']) fuzz.push(`/${a}${b}${c}`);
const leaked = fuzz.filter((v) => { const ok = safeInternalPath(v); return ok && new URL(ok, 'https://www.joinivy.ai').origin !== 'https://www.joinivy.ai'; });
assert(leaked.length === 0, `of ${fuzz.length} awkward spellings, none that is let through leads off the site (${leaked.slice(0, 3).map((v) => JSON.stringify(v)).join(', ') || 'none'})`);

console.log('\n[3] where it is used');
const auth = read('src/features/auth/AuthPage.jsx');
assert(/return safeInternalPath\(cand\);/.test(auth) && /import \{ safeInternalPath \} from '\.\.\/\.\.\/lib\/safeHref\.js';/.test(auth) && !/\/\^\\\/\(\?!\\\/\)\/\.test\(cand\)/.test(auth), 'the sign-in page checks its "go here next" address this way (the old check let "/\\evil.example" through)');
const bell = read('src/components/layout/NotificationBell.jsx');
assert(/const inside = safeInternalPath\(n\.url\);\s*if \(inside\) navigate\(inside\);\s*else if \(\/\^\(https\?:\|mailto:\)\/i\.test\(n\.url\)\) window\.location\.href = n\.url;/.test(bell), 'a notification link goes inside Ivy, or to a plain web or mail address, and nowhere else');

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
