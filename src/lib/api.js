// Lightweight fetch wrapper against /api on Vercel serverless.
//
// Surfaces useful error messages: tries the JSON body first (our endpoints
// return { error, message } shapes), falls back to plain text, and always
// includes the HTTP status because Vercel runs HTTP/2 which omits the
// reason-phrase (statusText is empty).
// Retry transient cold-start failures once. The first request to a
// freshly-deployed serverless function instance can race the schema
// bootstrap (especially when ensureSchemaApplied() is running the full
// migration); the second request typically lands cleanly. We only
// retry GET / safe methods automatically, and only on 500-class errors
// or network failures - never on 4xx (those are deterministic).
//
// Native iOS (Capacitor) twist:
//   • The WebView origin is `capacitor://localhost` (iOS) or
//     `https://localhost` (Android), so a relative `/api/…` URL resolves
//     to the wrong place. We prepend VITE_API_BASE_URL
//     (e.g. https://joinivy.ai) on native.
//   • Cross-origin XHR drops the SameSite=Lax session cookie. We attach
//     `Authorization: Bearer <jwt>` (token stored in iOS Keychain via
//     src/lib/nativeAuth.js) and `X-Client-Platform: ios` so the server
//     knows to look at the header instead of the cookie.
import { isNative, getPlatform } from './platform.js';
import { API_BASE, apiUrl } from './apiUrl.js';
import { getNativeAuthToken, primeNativeAuth } from './nativeAuth.js';
import { isOffline, noteNetworkFailure, noteNetworkSuccess, noteOfflineRequest, OFFLINE_MESSAGE } from './offline.js';

const RETRY_METHODS = new Set(['GET']);

// Empty on web (relative `/api/…` is same-origin), absolute on native
// builds: see src/lib/apiUrl.js, which also exports apiUrl() for the few
// callers that must build a server address themselves.
export { apiUrl };

// Helper mode (api/_lib/helpers.js): while the helper shell is mounted
// every request names the business the helper is acting on. The server
// only honours it on routes that opted in, and only for the user's own
// memberships; it never widens access on its own.
let helperWorkspace = null;
export function setHelperWorkspace(id) { helperWorkspace = id || null; }
export function getHelperWorkspace() { return helperWorkspace; }

// Headers every request carries: JSON content type when there is a body,
// native auth on the iOS/Android shell, plus anything the caller adds.
async function buildHeaders(body, opts = {}) {
  // Only set Content-Type when there's an actual body. Sending json content-type
  // on a bodiless DELETE/GET makes some serverless routing layers cranky.
  const headers = {};
  if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
  if (helperWorkspace) headers['X-Helper-Workspace'] = helperWorkspace;
  // Native auth - Bearer token + platform marker. The server's readSession
  // (api/_lib/auth.js) checks Authorization first, falls back to cookie.
  if (isNative()) {
    headers['X-Client-Platform'] = getPlatform();
    // First request after a cold start: load the token the last sign-in
    // stored on the device. Memoised, so this is a no-op afterwards.
    await primeNativeAuth();
    const tok = getNativeAuthToken();
    if (tok) headers['Authorization'] = `Bearer ${tok}`;
  }
  // Caller-supplied headers (e.g. Idempotency-Key on mutating POSTs).
  if (opts.headers) Object.assign(headers, opts.headers);
  return headers;
}

// networkErr.message is browser jargon ("Load failed" on WebKit, "Failed to
// fetch" on Chromium). Say what a person can act on and keep the raw text on
// the error for diagnostics. status 0 = the request never got an answer.
// Offline (src/lib/offline.js): the request never got an answer and either
// the browser says there is no connection or this is the second such
// failure. The message then says the plain thing - "You're offline. Try
// again when you have signal." - and err.offline is true, so screens with
// a saved copy can show it instead of an error.
function networkError(networkErr) {
  const aborted = networkErr?.name === 'AbortError';
  const err = Object.assign(
    new Error(aborted
      ? 'Request timed out - please try again.'
      : 'Could not reach Ivy. Check your connection and try again.'),
    { status: 0, cause: networkErr?.message || 'network error', aborted },
  );
  if (!aborted) {
    noteNetworkFailure(err);
    if (isOffline()) {
      err.message = OFFLINE_MESSAGE;
      err.offline = true;
    }
  }
  return err;
}

// Turns a non-2xx Response into the Error api.* throws: the server's own
// message when the body is our { error } shape, else the text, else the
// status. err.message is what screens show people. Never put the HTTP status
// in it ("401: Invalid email or password" reads like a crash). The status
// stays on err.status for code that needs to branch on it.
export async function httpError(res) {
  let detail = '';
  let parsed = null;
  try {
    const text = await res.text();
    try {
      parsed = JSON.parse(text);
      detail = parsed.error || parsed.message || '';
    } catch {
      // Not JSON (could be a Vercel error page or empty body).
      detail = text.slice(0, 280);
    }
  } catch { /* ignore body read errors */ }

  if (!detail && res.statusText) detail = res.statusText;
  if (!detail) detail = `HTTP ${res.status}`;
  return Object.assign(new Error(detail), { status: res.status, details: parsed });
}

// The raw fetch behind api.*, for a caller that reads the body itself (the
// Ivy reply stream). Same URL base, credentials, native auth and headers. A
// network failure throws the same status-0 error api.* does; the Response is
// returned as-is otherwise, non-2xx included (see httpError).
export async function apiFetch(method, path, body, opts = {}) {
  const headers = await buildHeaders(body, opts);
  try {
    const res = await fetch(`${API_BASE}/api${path}`, {
      method,
      headers,
      credentials: 'include',
      body: body ? JSON.stringify(body) : undefined,
      signal: opts.signal,
    });
    noteNetworkSuccess();
    return res;
  } catch (networkErr) {
    const err = networkError(networkErr);
    if (err.offline) noteOfflineRequest();
    throw err;
  }
}

export const SIGNED_OUT_MESSAGE = 'You have been signed out. Please sign in again.';

async function req(method, path, body, opts = {}) {
  const headers = await buildHeaders(body, opts);
  const url = `${API_BASE}/api${path}`;

  const doFetch = async () => {
    let res;
    // Optional timeout so a hung serverless function can't leave the UI
    // spinning forever (e.g. the Ivy load that "just keeps loading").
    // AbortController fires after opts.timeoutMs; the abort surfaces as
    // a status:0 error which the caller handles like any network error.
    const ctrl = opts.timeoutMs ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs) : null;
    try {
      res = await fetch(url, {
        method,
        headers,
        credentials: 'include',
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl ? ctrl.signal : undefined,
      });
    } catch (networkErr) {
      throw networkError(networkErr);
    } finally {
      if (timer) clearTimeout(timer);
    }
    noteNetworkSuccess();

    if (!res.ok) {
      const err = await httpError(res);
      // Signed out behind the scenes (the session ran out, or the account
      // was signed out elsewhere). Say that, instead of the bare word
      // "Unauthorized", and let the app send the person to sign in again.
      if (res.status === 401 && !/^\/auth\//.test(path)) {
        err.signedOut = true;
        if (/^(unauthori[sz]ed|authentication required|not authenticated|not signed in|sign in required)\.?$/i.test(err.message)) err.message = SIGNED_OUT_MESSAGE;
        try { window.dispatchEvent(new CustomEvent('ivy:unauthorized', { detail: { path } })); } catch { /* not in a browser */ }
      }
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  };

  const canRetry = opts.retry !== false && (RETRY_METHODS.has(method) || opts.retry === true);
  // Already offline before this request: fail fast, no 600ms retry, so a
  // screen can show its saved copy instead of a spinner.
  const wasOffline = isOffline() || (typeof navigator !== 'undefined' && navigator.onLine === false);
  try {
    return await doFetch();
  } catch (e) {
    // Which kind of request failed: lets the last-resort notice
    // (uncaughtNotice.js) speak up for a failed change, never for a load.
    try { e.method = method; } catch { /* frozen error */ }
    const transient = e.status === 0 || (e.status >= 500 && e.status < 600);
    if (canRetry && transient && !(wasOffline && e.status === 0)) {
      await new Promise((r) => setTimeout(r, 600));
      try { return await doFetch(); }
      catch (e2) { try { e2.method = method; } catch { /* frozen */ } if (e2.offline) noteOfflineRequest(); throw e2; }
    }
    if (e.offline) noteOfflineRequest();
    throw e;
  }
}

export const api = {
  get:   (p, opts)     => req('GET',    p, undefined, opts),
  post:  (p, b, opts)  => req('POST',   p, b, opts),
  put:   (p, b, opts)  => req('PUT',    p, b, opts),
  patch: (p, b, opts)  => req('PATCH',  p, b, opts),
  del:   (p, b, opts)  => req('DELETE', p, b, opts),
};
