// Where the server is.
//
// On the web the app and its server share an address, so '/api/...' works.
// Inside the iPhone app the page's own address is the app bundle
// (capacitor://localhost), so a bare '/api/...' address points at nothing
// and the request fails. Native builds are given the server's address at
// build time (VITE_API_BASE_URL, e.g. https://joinivy.ai); it is empty on
// the web. Vite inlines it, so this is a constant per bundle.
//
// NEVER write a bare '/api/...' address anywhere in src. Use api.get/post
// (src/lib/api.js) for anything that needs the person's sign-in, and
// apiUrl() for the few callers that must build the address themselves: a
// public call that deliberately sends no sign-in, a file download, a link.
// tests/app-server-addresses.test.mjs enforces this.
//
// Kept free of imports so public pages can use it without pulling in the
// signed-in app's request code.
export const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

// `path` is what api.get() takes: '/account/export', not '/api/account/export'.
export function apiUrl(path) {
  return `${API_BASE}/api${path}`;
}
