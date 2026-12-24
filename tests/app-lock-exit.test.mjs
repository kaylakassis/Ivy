// "Use password instead" on the Face ID lock screen signs the account out
// for real.
//
// The lock used to clear the stored token and one flag by itself and then
// show the sign-in screen. The signed-in user and the offline copy of the
// schedule, clients and messages stayed in memory, so in airplane mode a
// shortcut into the app showed the offline client list.
//
//   [1] the exit: real sign-out first, then unlock, then the sign-in screen
//   [2] the lock screen uses it, with the app's own signOut
//   [3] what the real sign-out forgets
//
// Not covered here: the behaviour on a real iPhone (Face ID, airplane
// mode, a home-screen shortcut). That needs a device.
//
// Run: node ./tests/app-lock-exit.test.mjs
import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const out = await build({
  entryPoints: [path.join(ROOT, 'src/lib/appLockExit.js')],
  bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
});
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'applock-')), 'appLockExit.mjs');
fs.writeFileSync(tmp, out.outputFiles[0].text);
const { leaveLockedApp } = await import(pathToFileURL(tmp).href);

console.log('\n[1] the exit');
{
  const log = [];
  let finishSignOut;
  const signOut = () => { log.push('signOut started'); return new Promise((r) => { finishSignOut = () => { log.push('signOut finished'); r(); }; }); };
  const done = leaveLockedApp({ signOut, unlock: () => log.push('unlock'), goToSignIn: () => log.push('signin') });
  await new Promise((r) => setTimeout(r, 30));
  assert(JSON.stringify(log) === '["signOut started"]', 'while the sign-out is running the lock stays up and nothing else is shown');
  finishSignOut();
  await done;
  assert(JSON.stringify(log) === '["signOut started","signOut finished","unlock","signin"]', `then the lock lifts and the sign-in screen is shown, in that order (${log.join(' > ')})`);
}
{
  // No network: the real signOut clears the device in its `finally` and
  // then rethrows the failed request.
  const log = [];
  const signOut = async () => { log.push('cleared'); throw new Error('Failed to fetch'); };
  let threw = false;
  try { await leaveLockedApp({ signOut, unlock: () => log.push('unlock'), goToSignIn: () => log.push('signin') }); } catch { threw = true; }
  assert(!threw && JSON.stringify(log) === '["cleared","unlock","signin"]', 'with no network it still ends on the sign-in screen, after the device is cleared');
}

console.log('\n[2] the lock screen');
const lock = read('src/components/NativeAppLock.jsx');
assert(/const \{ signOut \} = useAuth\(\);/.test(lock) && /await leaveLockedApp\(\{\s*signOut,/.test(lock), '"Use password instead" runs the app\'s own sign-out');
assert(/unlock: \(\) => \{ setLocked\(false\);/.test(lock) && /goToSignIn: \(\) => navigate\('\/signin', \{ replace: true \}\)/.test(lock), 'and only then lifts the lock and shows sign-in');
assert(!/api\.post\('\/auth\/logout'/.test(lock) && !/clearNativeAuthToken|clearDeviceCache|localStorage\.removeItem/.test(lock), 'it no longer does a partial clear-up of its own');
assert(/leaving \? 'Signing out…' : 'Use password instead'/.test(lock) && !/[–—]/.test(lock.slice(lock.indexOf('return ('))), 'the button says what is happening, in plain words');
assert(/\{isNative\(\) && <NativeAppLock\/>\}/.test(read('src/App.jsx')) && /<AuthProvider>/.test(read('src/main.jsx')), 'the lock is mounted inside the sign-in state it now uses');

console.log('\n[3] what the real sign-out forgets');
const auth = read('src/lib/auth.jsx');
const so = auth.slice(auth.indexOf('const signOut = useCallback('), auth.indexOf('}, []);', auth.indexOf('const signOut = useCallback(')));
assert(/try \{ await api\.post\('\/auth\/logout'\); \}\s*finally \{/.test(so), 'it clears the device whether or not the server could be reached');
const fin = so.slice(so.indexOf('finally {'));
assert(/setUser\(null\)/.test(fin), 'the signed-in user held in memory');
assert(/clearNativeAuthToken\(\)/.test(fin) && /stampSessionHint\(false\)/.test(fin), 'the stored token and the "signed in" mark');
assert(/await clearOfflineData\(\);/.test(fin), 'the offline copy of the schedule, clients and messages, and anything queued');
assert(/clearMeCache\(\)/.test(fin) && /clearDeviceCache\(\)/.test(fin), 'and the cached account answers');
const offline = read('src/lib/offlineData.js');
assert(/clearSnapshot\(\{ keepWorkspace \}\), clearOfflineQueue\(\)/.test(offline), 'clearing offline data covers both the saved copy and the queue');

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
