// One rule for every href that came from a user (site links, message
// attachments, client-supplied URLs): web links, mail/phone/SMS links,
// same-site paths and anchors render; anything else becomes '#'. The web
// CSP already blocks script URLs, but the native app renders the same
// bundle without that header, so the check lives in the markup too.
export function isSafeHref(value) {
  if (value == null) return true;
  const s = String(value).trim();
  if (s === '') return true;
  if (s.startsWith('#') || s.startsWith('/')) return !s.startsWith('//');
  return /^(https?:|mailto:|tel:|sms:)/i.test(s);
}

export function safeHref(value, fallback = '#') {
  return isSafeHref(value) ? value : fallback;
}

// A place inside this app that it is safe to send someone to when the
// address came from outside: the ?next= on the sign-in page, a link in a
// notification. Returns the path, or null.
//
// "Starts with one slash" is not enough. Browsers read a backslash as a
// slash and drop tabs and line breaks, so "/\\evil.example" and
// "/<tab>/evil.example" both mean another website. The page router in use
// (react-router 6) passes those straight through, and its fix exists only in
// a later major version, so the check lives here: no backslashes, no control
// characters, no scheme, and the address must still belong to this site
// after the browser's own URL rules are applied.
export function safeInternalPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return null;
  if (value !== '/' && !/^\/[^/\\]/.test(value)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.includes(':')) return null;
  try {
    const base = 'https://ivy-app.invalid';
    const u = new URL(value, base);
    if (u.origin !== base) return null;
  } catch {
    return null;
  }
  return value;
}
