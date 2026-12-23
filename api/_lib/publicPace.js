// A ceiling per visitor on the small public routes that had no limit at
// all: sitemaps, robots files, the push key, the custom-domain look-up and
// the launch-mode check. Each is a cheap read with nothing private in it,
// so the only thing to stop is one address asking thousands of times.
//
// 300 a minute per network address and route. A person's browser asks each
// of these once per page; a search engine reading sitemaps stays far below.
//
// Counted in the memory of the server answering, on purpose: these routes
// run on every page load, and a database write on each would cost more
// than the reads it protects. The price is that the count is per server,
// so it is a ceiling against hammering, not an exact allowance. Routes
// where exactness matters (sign-in, checkout, sending) use the
// database-backed limiter in rate-limit.js.
import { memRateLimit, getClientIp } from './rate-limit.js';

export const PUBLIC_READS_PER_MINUTE = 300;
export const PUBLIC_PACE_MESSAGE = 'Too many requests. Please wait a minute and try again.';

// true = refused, and a 429 has been sent.
export function publicReadsExceeded(req, res, route, max = PUBLIC_READS_PER_MINUTE) {
  const verdict = memRateLimit({ key: `pub:${route}:${getClientIp(req)}`, max, windowSeconds: 60 });
  if (verdict.allowed) return false;
  // Never let a shared cache keep the refusal and hand it to other visitors.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Retry-After', '60');
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    res.status(429).json({ error: PUBLIC_PACE_MESSAGE, retryAfterSeconds: 60 });
  } else {
    res.statusCode = 429;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: PUBLIC_PACE_MESSAGE, retryAfterSeconds: 60 }));
  }
  return true;
}
