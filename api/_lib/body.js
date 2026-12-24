// Helper to read JSON request body in Vercel serverless functions.
// Vercel normally parses automatically, but some runtimes pass a stream.
//
// Hard cap at MAX_BYTES to keep a malicious 50MB JSON POST from OOM'ing
// the function or blowing past Vercel's per-request limits silently.
// Webhooks that need bigger bodies (none today) should use readRawBody
// and set their own cap; both helpers reject once the threshold is hit.
const MAX_BYTES = 4 * 1024 * 1024; // 4MB - matches Vercel's default request limit

class PayloadTooLargeError extends Error {
  constructor(seen) {
    super(`Request body exceeded ${MAX_BYTES} bytes (saw ${seen})`);
    this.code = 'payload_too_large';
    this.status = 413;
  }
}

// A body that is not something an endpoint can use: JSON that does not
// parse, a JSON value that is not an object (a number, true/false, a
// list; no endpoint takes those), or a request that stopped before its
// end. These carry a status so serverError() answers 400 or 408, not
// "server error". An empty body, or null, is "nothing sent" and reads as {}.
class BadBodyError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
const INVALID_JSON = () => new BadBodyError('invalid_json', 'That request could not be read. Please try again.');
const NOT_AN_OBJECT = () => new BadBodyError('invalid_body', 'That request could not be read. Please try again.');
// How long a body may take to arrive once we start reading it.
const BODY_READ_MS = 30 * 1000;

function parseText(text) {
  if (text.length > MAX_BYTES) throw new PayloadTooLargeError(text.length);
  let parsed;
  try { parsed = JSON.parse(text); } catch { return {}; }
  return usable(parsed);
}
// Endpoints read named fields off the body, so anything but an object is
// refused here once instead of failing somewhere inside each of them.
function usable(parsed) {
  if (parsed === undefined || parsed === null) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw NOT_AN_OBJECT();
  return parsed;
}

export async function readBody(req, { timeoutMs = BODY_READ_MS } = {}) {
  // The host parses a JSON body before the handler runs and hands it over
  // as req.body. Reading it can throw (the host's own "Invalid JSON").
  let given;
  try { given = req.body; } catch { throw INVALID_JSON(); }
  if (given && typeof given === 'object') return usable(given);
  if (typeof given === 'string') return parseText(given);
  // null: nothing was sent. It used to fall through to the stream below,
  // which the host has already read to its end.
  if (given === null) return {};
  if (given !== undefined) throw NOT_AN_OBJECT();   // a number, true/false
  // Nothing parsed for us: read the stream. If the host already read it to
  // the end (a content type it does not parse) there is nothing left, and
  // waiting for an "end" that has already happened would hold the request
  // open until the function is cut off.
  if (typeof req.on !== 'function' || req.readableEnded) return {};
  return await new Promise((resolve, reject) => {
    let data = '';
    let seen = 0;
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const timer = setTimeout(() => finish(reject, new BadBodyError('body_timeout', 'That request took too long to arrive. Please try again.', 408)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('data', (c) => {
      seen += c.length;
      if (seen > MAX_BYTES) {
        req.destroy();
        return finish(reject, new PayloadTooLargeError(seen));
      }
      data += c;
    });
    req.on('end', () => {
      if (!data) return finish(resolve, {});
      let parsed;
      try { parsed = JSON.parse(data); } catch { return finish(reject, INVALID_JSON()); }
      try { finish(resolve, usable(parsed)); } catch (e) { finish(reject, e); }
    });
    req.on('error', (e) => finish(reject, e));
    // Cut off before the end: nobody is waiting for an answer.
    req.on('close', () => finish(reject, new BadBodyError('body_aborted', 'That request was cut off before it finished.')));
  });
}

// Reads the request body as a raw string, no JSON parsing. Required for
// signature verification (e.g. Stripe webhooks) where a single byte of
// re-formatting would invalidate the HMAC.
//
// The handler that uses this must opt out of Vercel body parsing:
//   export const config = { api: { bodyParser: false } };
export async function readRawBody(req) {
  if (typeof req.body === 'string') {
    if (req.body.length > MAX_BYTES) throw new PayloadTooLargeError(req.body.length);
    return req.body;
  }
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > MAX_BYTES) throw new PayloadTooLargeError(req.body.length);
    return req.body.toString('utf8');
  }
  // Already read to the end by the host: nothing left to wait for.
  if (typeof req.on !== 'function' || req.readableEnded) return '';
  return await new Promise((resolve, reject) => {
    let data = '';
    let seen = 0;
    req.on('data', (c) => {
      seen += c.length;
      if (seen > MAX_BYTES) {
        req.destroy();
        return reject(new PayloadTooLargeError(seen));
      }
      data += c;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
