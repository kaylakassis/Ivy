// Takes secret links out of anything sent to the error service.
//
// Many of Ivy's links ARE the key: /sign/<token>, /invoice/<token>, a
// calendar feed address, ?token=..., a password reset link. The error
// service records the page address, the address of every request the page
// made, and the text of errors, so without this those keys were copied to
// a third party and kept there, readable by anyone with access to it.
//
// Pure functions, no imports: used by the browser (src/lib/monitoring.js)
// and by the server (api/_lib/monitoring.js), and tested directly
// (tests/sec-scrub-url.test.mjs).
//
//   scrubUrl(url)     one address (absolute or a bare path)
//   scrubText(text)   any text that may contain addresses
//   scrubEvent(event) a whole error report, every string in it
//   scrubBreadcrumb(crumb)
export const REDACTED = '[redacted]';

// Paths whose NEXT segment is a secret: the public pages and the API
// routes behind them. `(?:api/)?` so both forms are covered.
const TOKEN_PATHS = [
  'sign', 'invoice', 'quote', 'review', 'exit',
  'invoice-pay', 'invoice-view', 'quote-view',
  'shops/invite', 'invite/group', 'helper/invite',
  'calendar/feed', 'reset-password', 'verify-email', 'unsubscribe',
];
const TOKEN_PATH_RE = new RegExp(`(^|/)((?:api/)?(?:${TOKEN_PATHS.join('|')}))/([^/?#\\s]+)`, 'gi');

// Query names whose value is a secret or names a person.
const SECRET_PARAMS = new Set([
  'token', 't', 's', 'sig', 'signature', 'invite', 'autopay', 'session_id',
  'code', 'state', 'key', 'secret', 'password', 'pass', 'otp', 'magic',
  'access_token', 'refresh_token', 'id_token', 'client_secret', 'setup_intent_client_secret',
  'payment_intent_client_secret', 'reset', 'verify', 'email', 'reschedule', 'cancel', 'manage',
  'ivy_feedback', 'auth', 'jwt', 'ticket', 'rebook',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A signed token (three dot-separated parts starting "eyJ"), or a long run
// of letters and digits with no meaning: a key, whatever it is called.
// Record ids (UUIDs) are not keys and stay, they are what makes a report
// useful.
function looksSecret(value) {
  let v = String(value || '');
  try { v = decodeURIComponent(v); } catch { /* keep as written */ }
  if (/^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(v)) return true;
  if (UUID_RE.test(v)) return false;
  return v.length >= 32 && /^[A-Za-z0-9_-]+$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v);
}

function scrubQuery(query) {
  return query.split('&').map((pair) => {
    if (!pair) return pair;
    const eq = pair.indexOf('=');
    if (eq < 0) return looksSecret(pair) ? REDACTED : pair;
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!value) return pair;
    let plain = name;
    try { plain = decodeURIComponent(name); } catch { /* keep as written */ }
    return SECRET_PARAMS.has(plain.toLowerCase()) || looksSecret(value) ? `${name}=${REDACTED}` : pair;
  }).join('&');
}

function scrubPath(path) {
  const cut = path.replace(TOKEN_PATH_RE, (_m, lead, prefix) => `${lead}${prefix}/${REDACTED}`);
  // Scheme and host are not path segments ("https://host/...").
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)(.*)$/i.exec(cut);
  const head = m ? m[1] : '';
  const rest = m ? m[2] : cut;
  return head + rest.split('/').map((seg) => (looksSecret(seg) ? REDACTED : seg)).join('/');
}

export function scrubUrl(input) {
  if (typeof input !== 'string' || !input) return input;
  let s = input;
  let hash = '';
  const h = s.indexOf('#');
  if (h >= 0) { hash = s.slice(h + 1); s = s.slice(0, h); }
  let query = null;
  const q = s.indexOf('?');
  if (q >= 0) { query = s.slice(q + 1); s = s.slice(0, q); }
  let out = scrubPath(s);
  if (query !== null) out += `?${scrubQuery(query)}`;
  if (h >= 0) {
    // After "#": a router path, or key=value pairs (sign-in returns).
    out += `#${hash.includes('=') && !hash.startsWith('/') ? scrubQuery(hash) : scrubUrl(hash)}`;
  }
  return out;
}

// An address inside other text: "scheme://..." up to a space or quote, or
// a path that starts a word ("/sign/abc"). Each one goes through scrubUrl.
const URL_IN_TEXT_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]]+|(?<![\w.:/@-])\/[A-Za-z0-9_][A-Za-z0-9_\-./%~+]*(?:\?[^\s"'<>`)\]]*)?(?:#[^\s"'<>`)\]]*)?/gi;
// A name=value pair with no address around it (a query string recorded on
// its own). After ? or & every secret name counts; elsewhere in a sentence
// only the names that cannot mean anything else, so "t=5" in an ordinary
// message is left alone. A long opaque value goes either way.
const PAIR_IN_TEXT_RE = /(^|[?&\s"'(])([A-Za-z_][A-Za-z0-9_.-]{0,40})=([^&\s"'<>`)\]#]+)/g;
const ALWAYS_SECRET = new Set(['token', 'access_token', 'refresh_token', 'id_token', 'client_secret', 'autopay', 'invite', 'session_id', 'signature', 'password', 'secret', 'rebook', 'jwt']);
export function scrubText(input) {
  if (typeof input !== 'string' || !input) return input;
  if (!input.includes('/') && !input.includes('=')) return input;
  const out = input.replace(URL_IN_TEXT_RE, (m) => {
    // Punctuation that ends the sentence, not the address.
    const tail = (/[.,:;!?]+$/.exec(m) || [''])[0];
    return scrubUrl(tail ? m.slice(0, -tail.length) : m) + tail;
  });
  return out.replace(PAIR_IN_TEXT_RE, (m, lead, name, value) => {
    if (value.startsWith('[redacted')) return m;
    const n = name.toLowerCase();
    const secret = lead === '?' || lead === '&' ? SECRET_PARAMS.has(n) : ALWAYS_SECRET.has(n);
    return secret || looksSecret(value) ? `${lead}${name}=${REDACTED}` : m;
  });
}

// Parts of a report that hold code locations, not addresses a person
// visited. They are left as they are so stack traces still resolve.
const SKIP_KEYS = new Set(['stacktrace', 'frames', 'debug_meta', 'sdk', 'modules', 'event_id', 'trace_id', 'span_id', 'parent_span_id']);

function scrubDeep(value, depth) {
  if (typeof value === 'string') return scrubText(value);
  if (!value || typeof value !== 'object' || depth > 8) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = scrubDeep(value[i], depth + 1);
    return value;
  }
  for (const key of Object.keys(value)) {
    if (SKIP_KEYS.has(key)) continue;
    // A raw query string has no "?" or "/" to mark it as an address.
    if (key === 'query_string' && typeof value[key] === 'string') { value[key] = scrubQuery(value[key]); continue; }
    try { value[key] = scrubDeep(value[key], depth + 1); } catch { /* a read-only field: leave it */ }
  }
  return value;
}

// The report itself is returned (changed in place), never dropped: a
// scrubber that fails must not cost the report.
export function scrubEvent(event) {
  try { return scrubDeep(event, 0); } catch { return event; }
}
export function scrubBreadcrumb(crumb) {
  try { return scrubDeep(crumb, 0); } catch { return crumb; }
}
