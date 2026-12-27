// The iPhone app keeps its sign-in token in the Keychain, as a
// this-device-only item, not in the app's preferences (which are copied into
// device backups). src/lib/nativeAuth.js
//
//   [1] a new sign-in goes to the Keychain and nowhere else
//   [2] someone signed in on the older build is moved across, once, safely
//   [3] a Keychain that does not work never costs anyone their sign-in
//   [4] signing out clears both places
//   [5] deleting the app and installing it again does not sign you back in
//   [6] the web is untouched, and the build is wired for the plugin
//
// The device storage is replaced by stand-ins; the real plugin can only run
// on a phone. Run: node --import ./tests/bootstrap.mjs tests/native-auth-keychain.test.mjs
import { readFileSync } from 'node:fs';
import { primeNativeAuth, getNativeAuthToken, setNativeAuthToken, clearNativeAuthToken, _useStoresForTest } from '../src/lib/nativeAuth.js';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// A phone: two places a token can be, a log of what was done to them, and
// switches to make either place misbehave.
function phone({ keychain = null, prefs = null, installed = true } = {}) {
  const state = { keychain, prefs, installed, log: [], break: {} };
  const guard = (name) => { state.log.push(name); if (state.break[name]) throw new Error(`${name} failed`); };
  const stores = {
    secure: {
      async get() { guard('secure.get'); return state.keychain; },
      async set(t) { guard('secure.set'); state.keychain = state.break.corruptWrite ? `${t}x` : t; },
      async remove() { guard('secure.remove'); state.keychain = null; },
    },
    legacy: {
      async get() { guard('legacy.get'); return state.prefs; },
      async set(t) { guard('legacy.set'); state.prefs = t; },
      async remove() { guard('legacy.remove'); state.prefs = null; },
      async installed() { guard('legacy.installed'); return state.installed; },
      async markInstalled() { guard('legacy.markInstalled'); state.installed = true; },
    },
  };
  _useStoresForTest(stores);
  return state;
}
// "Close and reopen the app": same phone, fresh memory.
const relaunch = (state) => { const { log, break: b, ...rest } = state; const next = phone(rest); next.break = b; Object.assign(state, { log: next.log }); return next; };

console.log('\n[1] a new sign-in goes to the Keychain and nowhere else');
let p = phone();
assert(await primeNativeAuth() === null && getNativeAuthToken() === null, 'a phone nobody has signed in on has no token');
await setNativeAuthToken('token-A');
assert(p.keychain === 'token-A' && p.prefs === null && getNativeAuthToken() === 'token-A', 'signing in puts the token in the Keychain, and not in preferences');
assert(p.log.indexOf('secure.get', p.log.indexOf('secure.set')) > -1, 'the Keychain is read back after writing, to prove the token is really there');
p = phone({ keychain: 'token-A' });
assert(await primeNativeAuth() === 'token-A' && getNativeAuthToken() === 'token-A' && p.prefs === null, 'the next launch finds it in the Keychain');
const first = primeNativeAuth(); const second = primeNativeAuth();
assert(first !== undefined && await first === await second && p.log.filter((l) => l === 'secure.get').length === 1, 'asking twice at launch reads the Keychain once');

console.log('\n[2] someone signed in on the older build is moved across');
p = phone({ prefs: 'old-token', installed: false });
assert(await primeNativeAuth() === 'old-token', 'they are still signed in on the first launch of the new build');
assert(p.keychain === 'old-token' && p.prefs === null && p.installed === true, 'their token is now in the Keychain and gone from preferences');
assert(p.log.indexOf('legacy.remove') > p.log.lastIndexOf('secure.set') && p.log.slice(p.log.lastIndexOf('secure.set')).includes('secure.get'), 'the old copy is deleted only after the Keychain copy has been read back');
p = phone({ keychain: 'old-token', prefs: null });
assert(await primeNativeAuth() === 'old-token' && !p.log.includes('secure.set') && !p.log.includes('legacy.set'), 'the launch after that moves nothing');
p = phone({ keychain: 'old-token', prefs: 'old-token' });
assert(await primeNativeAuth() === 'old-token' && p.prefs === null && p.keychain === 'old-token', 'a move that was cut off halfway (token in both places) is finished on the next launch');
p = phone({ keychain: 'newer', prefs: 'older' });
assert(await primeNativeAuth() === 'newer' && p.prefs === null, 'if the two places ever disagree, the Keychain wins and the old copy is cleared');

console.log('\n[3] a Keychain that does not work never costs anyone their sign-in');
p = phone({ prefs: 'old-token', installed: false }); p.break['secure.set'] = true;
assert(await primeNativeAuth() === 'old-token' && p.prefs === 'old-token' && p.keychain === null, 'if the move fails, they stay signed in and the old copy is kept');
p = phone({ prefs: 'old-token' }); p.break.corruptWrite = true;
assert(await primeNativeAuth() === 'old-token' && p.prefs === 'old-token' && p.keychain === null, 'if the Keychain gives back something different from what was written, the old copy is kept and the bad Keychain value is removed');
p = phone({ prefs: 'old-token' }); p.break['secure.get'] = true;
assert(await primeNativeAuth() === 'old-token' && p.prefs === 'old-token', 'if the Keychain cannot even be read, the old copy is used and kept');
p = phone({ prefs: 'old-token' }); p.break['secure.set'] = true;
await primeNativeAuth(); p.break = {};
const later = relaunch(p);
assert(await primeNativeAuth() === 'old-token' && later.keychain === 'old-token' && later.prefs === null, 'and the move is tried again, and succeeds, on a later launch');
p = phone(); p.break['secure.set'] = true;
await setNativeAuthToken('token-B');
assert(getNativeAuthToken() === 'token-B' && p.prefs === 'token-B' && p.keychain === null, 'a new sign-in while the Keychain is refusing is kept the old way, so the person is not asked to sign in at every launch');
p = phone({ keychain: 'stale' }); p.break.corruptWrite = true;
await setNativeAuthToken('token-C');
assert(p.prefs === 'token-C' && p.keychain === null, 'and a half-written Keychain value is removed, so a stale token cannot be picked over the new one');
const after = relaunch({ ...p, break: {} });
assert(await primeNativeAuth() === 'token-C' && after.keychain === 'token-C' && after.prefs === null, 'which is then moved to the Keychain once it works again');
p = phone(); p.break['secure.set'] = true; p.break['legacy.set'] = true;
let threw = false; try { await setNativeAuthToken('token-D'); } catch { threw = true; }
assert(threw && getNativeAuthToken() === 'token-D', 'if neither place will take the token, the sign-in says so (and still works until the app is closed)');
p = phone({ keychain: 'token-A' }); p.break['legacy.get'] = true; p.break['legacy.installed'] = true;
assert(await primeNativeAuth() === 'token-A', 'broken preferences do not stop a Keychain sign-in from loading');

console.log('\n[4] signing out clears both places');
p = phone({ keychain: 'token-A', prefs: 'token-A' });
await primeNativeAuth(); p.prefs = 'token-A';
await clearNativeAuthToken();
assert(getNativeAuthToken() === null && p.keychain === null && p.prefs === null, 'the token is gone from memory, the Keychain and preferences');
assert(await primeNativeAuth() === null && (relaunch(p), await primeNativeAuth()) === null, 'and stays gone after the app is reopened');
p = phone({ keychain: 'token-A', prefs: 'token-A' }); p.break['secure.remove'] = true;
threw = false; try { await clearNativeAuthToken(); } catch { threw = true; }
assert(threw && p.prefs === null && getNativeAuthToken() === null, 'if the Keychain will not delete, the other place is still cleared and the failure is reported');
p = phone({ keychain: 'token-A', prefs: 'token-A' }); p.break['legacy.remove'] = true;
threw = false; try { await clearNativeAuthToken(); } catch { threw = true; }
assert(threw && p.keychain === null, 'and the same the other way round');

console.log('\n[5] deleting the app and installing it again does not sign you back in');
// iOS keeps Keychain items when an app is deleted; preferences are wiped.
p = phone({ keychain: 'token-from-before', prefs: null, installed: false });
assert(await primeNativeAuth() === null && p.keychain === null && p.installed === true, 'a fresh install throws away a token left in the Keychain by an earlier install');
await setNativeAuthToken('token-new');
const reopened = relaunch(p);
assert(await primeNativeAuth() === 'token-new' && reopened.keychain === 'token-new', 'signing in after that works and survives reopening the app');
p = phone({ keychain: 'token-from-before', installed: false }); p.break['legacy.markInstalled'] = true;
assert(await primeNativeAuth() === 'token-from-before' && p.keychain === 'token-from-before', 'if the "installed" mark cannot be saved, nothing is thrown away (or it would sign people out at every launch)');
p = phone({ prefs: 'old-token', keychain: null, installed: false });
await primeNativeAuth();
assert(p.keychain === 'old-token' && p.log.indexOf('legacy.markInstalled') < p.log.indexOf('secure.set'), 'an upgrade from the older build is not mistaken for a fresh install');
p = phone({ keychain: 'token-A', installed: true });
assert(await primeNativeAuth() === 'token-A' && !p.log.includes('legacy.markInstalled'), 'an ordinary launch checks the mark and changes nothing');

console.log('\n[6] the web is untouched, and the build is wired for the plugin');
const web = phone({ keychain: 'k', prefs: 'p' });
_useStoresForTest({ secure: { get() { throw new Error('touched'); }, set() { throw new Error('touched'); }, remove() { throw new Error('touched'); } }, legacy: { get() { throw new Error('touched'); }, set() { throw new Error('touched'); }, remove() { throw new Error('touched'); }, installed() { throw new Error('touched'); }, markInstalled() { throw new Error('touched'); } } }, { native: false });
let webOk = true; try { await primeNativeAuth(); await setNativeAuthToken('w'); await clearNativeAuthToken(); } catch { webOk = false; }
assert(webOk && web.keychain === 'k', 'in a browser no device storage is touched at all');
_useStoresForTest(null);
assert(await primeNativeAuth() === null, 'and with the real storage, outside the app, there is simply no token');
const src = read('src/lib/nativeAuth.js');
assert(/import\('@aparajita\/capacitor-secure-storage'\)/.test(src) && !/^import .*capacitor-secure-storage/m.test(src), 'the plugin is loaded only inside the app, never into the web bundle up front');
assert(/SecureStorage\.set\(KEY, token, false, false, m\.KeychainAccess\.afterFirstUnlockThisDeviceOnly\)/.test(src), 'the token is stored as this-device-only and not synced to iCloud');
const pkg = JSON.parse(read('package.json'));
assert(/^8\./.test(pkg.dependencies['@aparajita/capacitor-secure-storage'] || '') && /^\^?8\./.test(pkg.dependencies['@capacitor/core']), 'the plugin release matches the Capacitor version the app is built with');
assert(/pod 'AparajitaCapacitorSecureStorage', :path => '..\/..\/node_modules\/@aparajita\/capacitor-secure-storage'/.test(read('ios/App/Podfile')), 'the iOS build installs the plugin');

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
