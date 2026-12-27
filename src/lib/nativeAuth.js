// Native-side auth token storage.
//
// On the web the session lives in an HttpOnly cookie (set by /api/auth/login
// etc.) and the browser sends it automatically. On native (Capacitor),
// the WebView origin is `https://localhost` while the API lives at our
// production domain - cross-origin XHR drops the SameSite=Lax cookie,
// so we instead keep the raw JWT on the device and attach it as
// `Authorization: Bearer <token>` on every request.
//
// WHERE THAT IS: the iOS Keychain (Android: the Keystore), through
// @aparajita/capacitor-secure-storage, stored as "this device only". The
// Keychain is encrypted by the system, and a this-device-only item is left
// out of iCloud and computer backups, so a copy of someone's backup no
// longer carries a working 30-day sign-in.
//
// Before that it was kept with @capacitor/preferences (UserDefaults), which
// IS copied into backups. People who signed in on an older build still have
// it there, so the first launch of this build moves it: read the old place,
// write the Keychain, read it back, and only then delete the old copy. If
// the Keychain cannot be used at all (it should always be available, but a
// sign-in must never be lost to a storage hiccup) the old place keeps
// working and the move is tried again on the next launch.
//
// REINSTALLS: iOS keeps Keychain items when an app is deleted, where the old
// storage was wiped with the app. Without care, deleting Ivy and installing
// it again would open already signed in. So the first launch of an install
// (no "installed" mark in the app's own preferences, which ARE wiped with
// the app) throws away any token found in the Keychain. An upgrade from the
// older build is told apart by the token still sitting in the old place.
//
// The token is returned by login/signup endpoints when the X-Client-Platform
// header is set (so web responses keep the cookie-only shape).
//
// All exports are async because the plugins are dynamically imported -
// keeps the web bundle from pulling the Capacitor SDK.
import { isNative } from './platform.js';

const KEY = 'ivy_session_token';
const INSTALLED_KEY = 'ivy_installed';

let memoryToken = null;
let primed = false;
let primePromise = null;

// Returns the MODULE, not the plugin proxy. Returning the proxy from an
// async function makes the promise machinery look for `.then` on it, and
// Capacitor's proxy turns that lookup into a plugin call that never
// resolves - so `await prefs()` would hang forever and the first API
// request (which waits on primeNativeAuth) would never be sent.
async function prefs() {
  if (!isNative()) return null;
  return import('@capacitor/preferences');
}
async function secureModule() {
  if (!isNative()) return null;
  return import('@aparajita/capacitor-secure-storage');
}

// The two places a token can be, behind the same three calls. Each call
// may throw; callers decide what a failure means.
const realStores = {
  secure: {
    async get() {
      const m = await secureModule();
      const value = await m.SecureStorage.get(KEY);
      return typeof value === 'string' && value ? value : null;
    },
    async set(token) {
      const m = await secureModule();
      // Not synced to iCloud, readable after the first unlock following a
      // restart (so a notification can open the app), never restored onto
      // another device.
      await m.SecureStorage.set(KEY, token, false, false, m.KeychainAccess.afterFirstUnlockThisDeviceOnly);
    },
    async remove() {
      const m = await secureModule();
      await m.SecureStorage.remove(KEY, false);
    },
  },
  legacy: {
    async get() {
      const m = await prefs();
      const { value } = await m.Preferences.get({ key: KEY });
      return value || null;
    },
    async set(token) {
      const m = await prefs();
      await m.Preferences.set({ key: KEY, value: token });
    },
    async remove() {
      const m = await prefs();
      await m.Preferences.remove({ key: KEY });
    },
    // The "this install has run before" mark. It lives here on purpose:
    // preferences are deleted with the app, the Keychain is not.
    async installed() {
      const m = await prefs();
      const { value } = await m.Preferences.get({ key: INSTALLED_KEY });
      return value === '1';
    },
    async markInstalled() {
      const m = await prefs();
      await m.Preferences.set({ key: INSTALLED_KEY, value: '1' });
    },
  },
};

let stores = realStores;
let nativeCheck = isNative;

// Tests only: swap the device storage for stand-ins and start afresh.
export function _useStoresForTest(replacement, { native = true } = {}) {
  stores = replacement || realStores;
  nativeCheck = replacement ? () => native : isNative;
  memoryToken = null; primed = false; primePromise = null;
}

const quietly = async (fn) => { try { return await fn(); } catch { return undefined; } };

// Put the token in the Keychain and prove it is there. True only when a
// read gives back exactly what was written.
async function storeSecurely(token) {
  let stored = false;
  try {
    await stores.secure.set(token);
    stored = (await stores.secure.get()) === token;
  } catch {
    stored = false;
  }
  // A write that failed or did not read back must leave nothing behind:
  // the Keychain is read first at launch, so a wrong or stale value there
  // would be picked over the good copy in the old place.
  if (!stored) await quietly(() => stores.secure.remove());
  return stored;
}

// On the first launch after installing, drop a Keychain token left by an
// earlier install of the app (see REINSTALLS above). Nothing is dropped
// unless the mark can be written first: if preferences are not working,
// wiping on every launch would sign the person out every time.
async function firstLaunchOfThisInstall() {
  let seen;
  try { seen = await stores.legacy.installed(); } catch { return; }
  if (seen) return;
  const upgrading = !!(await quietly(() => stores.legacy.get()));
  try { await stores.legacy.markInstalled(); } catch { return; }
  if (!upgrading) await quietly(() => stores.secure.remove());
}

// Load the token once on app boot so subsequent reads are sync from
// memory. Safe to call repeatedly - returns the same in-flight promise.
export function primeNativeAuth() {
  if (primed) return Promise.resolve(memoryToken);
  if (primePromise) return primePromise;
  primePromise = (async () => {
    try {
      if (!nativeCheck()) return null;
      await firstLaunchOfThisInstall();
      const secure = await quietly(() => stores.secure.get());
      if (secure) {
        memoryToken = secure;
        // A copy left behind in the old place (a move interrupted halfway)
        // is cleared now that the Keychain has it.
        if (await quietly(() => stores.legacy.get())) await quietly(() => stores.legacy.remove());
        return memoryToken;
      }
      const legacy = await quietly(() => stores.legacy.get());
      memoryToken = legacy || null;
      // One-time move for people who signed in on an older build. The old
      // copy is deleted only once the Keychain has been read back.
      if (legacy && await storeSecurely(legacy)) await quietly(() => stores.legacy.remove());
    } catch {
      memoryToken = null;
    } finally {
      primed = true;
    }
    return memoryToken;
  })();
  return primePromise;
}

export function getNativeAuthToken() {
  return memoryToken;
}

export async function setNativeAuthToken(token) {
  memoryToken = token || null;
  if (!nativeCheck()) return;
  if (token) {
    if (await storeSecurely(token)) {
      await quietly(() => stores.legacy.remove());
    } else {
      // Keychain refused (and storeSecurely left it empty): keep the
      // person signed in the old way. The next launch moves it across.
      await stores.legacy.set(token);
    }
    return;
  }
  // Signing out clears both places. Both are attempted even if one fails,
  // and a failure is reported so the caller knows the device may still
  // hold a token.
  const results = await Promise.allSettled([stores.secure.remove(), stores.legacy.remove()]);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

export async function clearNativeAuthToken() {
  return setNativeAuthToken(null);
}
