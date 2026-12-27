// Sends one error to the crash-reporting service (Sentry) with a single
// HTTPS request, in place of the full server SDK.
//
// Why not the SDK: every file under api/ becomes its own function, and the
// build copies whatever a function can reach into it. The SDK is about
// 2,600 files. Because monitoring.js is reachable from every handler, all of
// them carried it, and packaging ~450 functions that way pushed production
// builds past the host's time limit. The server only ever did one thing with
// the SDK (report an exception with a few tags), so that is all this does.
// tests/crash-report.test.mjs keeps the SDK out of api/.
//
// What is sent is the service's "envelope": three lines of JSON (envelope
// header, item header, event) posted to /api/<project>/envelope/ with the
// public key from the DSN in the query string. The shape matches what the
// official SDK sent for the same error.
//
// Nothing here throws and nothing here is awaited by a request handler.
import crypto from 'node:crypto';
import os from 'node:os';

export const REPORTER = { name: 'ivy.crash-report', version: '1.0.0' };

const SEND_TIMEOUT_MS = 2500;
const MAX_FRAMES = 50;
const MAX_CAUSES = 5;
const MAX_MESSAGE = 8192;

// ── DSN ────────────────────────────────────────────────────────────────
// https://<public key>@<host>[:port]/[path/]<project id>
// Returns where to post and the key, or null when the DSN is unusable.
export function parseDsn(dsn) {
  if (typeof dsn !== 'string' || !dsn.trim()) return null;
  let url;
  try { url = new URL(dsn.trim()); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const publicKey = decodeURIComponent(url.username || '');
  if (!publicKey) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const last = parts.pop() || '';
  const projectId = (/^\d+/.exec(last) || [])[0];
  if (!projectId) return null;
  const prefix = parts.length ? `/${parts.join('/')}` : '';
  const query = new URLSearchParams({
    sentry_version: '7',
    sentry_key: publicKey,
    sentry_client: `${REPORTER.name}/${REPORTER.version}`,
  });
  return {
    publicKey,
    projectId,
    endpoint: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/?${query}`,
  };
}

// ── Stack ──────────────────────────────────────────────────────────────
// "    at fn (file:line:col)" / "    at file:line:col" / "    at async fn (...)"
const FRAME_WITH_FN = /^\s*at (?:async )?(.+?) \((.+?)(?::(\d+))?(?::(\d+))?\)\s*$/;
const FRAME_BARE = /^\s*at (?:async )?(.+?)(?::(\d+))?(?::(\d+))?\s*$/;

function frameFrom(line) {
  let fn; let file; let lineno; let colno;
  let m = FRAME_WITH_FN.exec(line);
  if (m) {
    [, fn, file, lineno, colno] = m;
  } else {
    m = FRAME_BARE.exec(line);
    if (!m) return null;
    [, file, lineno, colno] = m;
  }
  if (!file) return null;
  const filename = file.startsWith('file://') ? decodeURIComponent(file.slice(7)) : file;
  const frame = { filename };
  if (fn) frame.function = fn.replace(/^new /, '').slice(0, 200);
  if (lineno) frame.lineno = Number(lineno);
  if (colno) frame.colno = Number(colno);
  // Our own code is anything that is not Node itself and not a dependency.
  frame.in_app = !(filename.startsWith('node:') || filename.includes('/node_modules/') || !filename.startsWith('/'));
  return frame;
}

// The service wants the oldest call first and the line that threw last,
// which is the reverse of how a stack is printed.
export function parseStack(stack) {
  if (typeof stack !== 'string') return [];
  const frames = [];
  for (const line of stack.split('\n')) {
    if (!/^\s*at /.test(line)) continue;
    const frame = frameFrom(line);
    if (frame) frames.push(frame);
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames.reverse();
}

// ── Values that can be turned into JSON safely ─────────────────────────
// Tags and extras come from handlers and can hold anything: loops,
// big buffers, errors. Flatten to something small that always serialises.
export function plain(value, depth = 4, seen = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null;
  const t = typeof value;
  if (t === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}...` : value;
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (t === 'boolean') return value;
  if (t === 'bigint') return value.toString();
  if (t === 'function' || t === 'symbol') return `[${t}]`;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '[invalid date]' : value.toISOString();
  if (value instanceof Error) return { name: value.name, message: String(value.message).slice(0, 2000) };
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return `[buffer ${value.length} bytes]`;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary]';
  if (seen.has(value)) return '[circular]';
  if (depth <= 0) return Array.isArray(value) ? '[array]' : '[object]';
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.slice(0, 50).map((v) => plain(v, depth - 1, seen));
  } else {
    out = {};
    let n = 0;
    for (const key of Object.keys(value)) {
      if (n++ >= 50) { out['...'] = 'more keys left out'; break; }
      let v;
      try { v = value[key]; } catch { v = '[unreadable]'; }
      out[key] = plain(v, depth - 1, seen);
    }
  }
  seen.delete(value);
  return out;
}

// ── Event ──────────────────────────────────────────────────────────────
function exceptionFrom(err) {
  if (err instanceof Error || (err && typeof err === 'object' && typeof err.message === 'string' && typeof err.stack === 'string')) {
    const value = { type: String(err.name || 'Error').slice(0, 200), value: String(err.message).slice(0, MAX_MESSAGE) };
    const frames = parseStack(err.stack);
    if (frames.length) value.stacktrace = { frames };
    return value;
  }
  if (typeof err === 'string') return { type: 'Error', value: err.slice(0, MAX_MESSAGE) };
  if (err && typeof err === 'object') {
    const keys = Object.keys(err).slice(0, 20).join(', ');
    return { type: 'Error', value: `Something that is not an error was thrown, with keys: ${keys || '(none)'}` };
  }
  return { type: 'Error', value: String(err).slice(0, MAX_MESSAGE) };
}

// One event, in the shape the service documents for errors. `scope` is
// what monitoring.js already attached: tags, the user id and named
// contexts. Everything in it is flattened first so it cannot fail to send.
export function buildEvent(err, { tags, user, contexts, environment } = {}) {
  // A wrapped error ("cause") is listed before the error that wrapped it.
  const chain = [];
  const seen = new Set();
  for (let e = err; e !== undefined && e !== null && chain.length <= MAX_CAUSES && !seen.has(e); e = e?.cause) {
    seen.add(e);
    chain.unshift(e);
    if (!(e instanceof Error)) break;
  }
  const values = (chain.length ? chain : [err]).map((e) => ({
    ...exceptionFrom(e),
    mechanism: { type: 'generic', handled: true },
  }));

  const event = {
    event_id: crypto.randomUUID().replace(/-/g, ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    environment: environment || 'production',
    server_name: os.hostname(),
    exception: { values },
    contexts: {
      trace: { trace_id: crypto.randomBytes(16).toString('hex'), span_id: crypto.randomBytes(8).toString('hex') },
      runtime: { name: 'node', version: process.version },
    },
    sdk: { name: REPORTER.name, version: REPORTER.version },
  };

  if (contexts && typeof contexts === 'object') {
    for (const [name, ctx] of Object.entries(contexts)) {
      if (name === 'trace' || name === 'runtime') continue;
      if (ctx && typeof ctx === 'object') event.contexts[name] = plain(ctx);
    }
  }
  if (!(err instanceof Error) && err && typeof err === 'object') {
    event.contexts.thrown = plain(err);
  }
  if (tags && typeof tags === 'object') {
    const out = {};
    for (const [key, v] of Object.entries(tags)) {
      if (v === undefined || v === null || v === '') continue;
      // The service limits a tag to 32 characters of name and 200 of value.
      out[String(key).slice(0, 32)] = String(v).replace(/\n/g, ' ').slice(0, 200);
    }
    if (Object.keys(out).length) event.tags = out;
  }
  if (user && user.id !== undefined && user.id !== null) event.user = { id: String(user.id) };
  return event;
}

// Three lines: envelope header, item header, the event.
export function buildEnvelope(event, now = new Date()) {
  const header = { event_id: event.event_id, sent_at: now.toISOString(), sdk: { ...REPORTER } };
  return `${JSON.stringify(header)}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}`;
}

// ── Sending ────────────────────────────────────────────────────────────
// When the service says "too many" it also says for how long. Stay quiet
// for that long instead of sending reports it will throw away.
let pausedUntil = 0;
export function _resetCrashReportPause() { pausedUntil = 0; }

function retryAfterMs(res) {
  const limits = res.headers.get('x-sentry-rate-limits');
  const first = limits ? Number(String(limits).split(':')[0]) : NaN;
  const header = Number(res.headers.get('retry-after'));
  const seconds = Number.isFinite(first) && first > 0 ? first : (Number.isFinite(header) && header > 0 ? header : 60);
  return Math.min(seconds, 60 * 60) * 1000;
}

// Resolves to { outcome, eventId, status }. outcome is 'sent', 'off' (no
// usable DSN), 'paused', 'refused' (the service answered with an error) or
// 'failed' (no answer). eventId is the id the service will file the report
// under, when one was built. Never rejects.
export async function sendCrashReportDetailed(err, scope = {}, { dsn = process.env.SENTRY_DSN, fetchImpl = globalThis.fetch } = {}) {
  let eventId = null;
  try {
    const target = parseDsn(dsn);
    if (!target || typeof fetchImpl !== 'function') return { outcome: 'off', eventId, status: null };
    if (Date.now() < pausedUntil) return { outcome: 'paused', eventId, status: null };
    const event = buildEvent(err, scope);
    eventId = event.event_id;
    const res = await fetchImpl(target.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-sentry-envelope' },
      body: buildEnvelope(event),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.status === 429) {
      pausedUntil = Date.now() + retryAfterMs(res);
      return { outcome: 'paused', eventId, status: 429 };
    }
    return { outcome: res.ok ? 'sent' : 'refused', eventId, status: res.status };
  } catch {
    return { outcome: 'failed', eventId, status: null };
  }
}

// The same, for callers that only want to know how it went.
export async function sendCrashReport(err, scope = {}, options = {}) {
  return (await sendCrashReportDetailed(err, scope, options)).outcome;
}
