// Server errors are reported to the crash-reporting service with one small
// HTTPS request (api/_lib/crashReport.js), not with the service's full
// library. The library added about 2,600 files to every one of the ~450
// functions under api/, and packaging them pushed production builds past the
// host's time limit, so deploys failed.
//
// This file checks that a report is still sent, that it has the shape the
// service accepts (the same shape the official library sent for the same
// error), that nothing here can fail a request, and that the library does
// not find its way back into api/.
//
// Run: node --import ./tests/bootstrap.mjs tests/crash-report.test.mjs
import http from 'node:http';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDsn, parseStack, plain, buildEvent, buildEnvelope, sendCrashReport,
  _resetCrashReportPause, REPORTER,
} from '../api/_lib/crashReport.js';
import { reportError } from '../api/_lib/monitoring.js';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A stand-in for the service: records what arrives and answers as told.
const received = [];
let answer = { status: 200, headers: {}, body: '{"id":"ok"}', delayMs: 0 };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    const a = answer;
    setTimeout(() => {
      res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers });
      res.end(a.body);
    }, a.delayMs);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const DSN = `http://publickey123@127.0.0.1:${port}/4507`;
const waitFor = async (n, ms = 3000) => { const end = Date.now() + ms; while (received.length < n && Date.now() < end) await sleep(10); return received.length >= n; };
const parts = (body) => { const lines = body.split('\n'); return { lines, header: JSON.parse(lines[0]), item: JSON.parse(lines[1]), event: JSON.parse(lines[2]) }; };

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));
const savedEnv = { dsn: process.env.SENTRY_DSN, env: process.env.SENTRY_ENVIRONMENT, vercel: process.env.VERCEL_ENV };
const realError = console.error;
console.error = () => {};

try {
  console.log('\n[1] the address a report is sent to');
  const d = parseDsn('https://abc123@o4501.ingest.us.sentry.io/4507');
  assert(d?.endpoint === `https://o4501.ingest.us.sentry.io/api/4507/envelope/?sentry_version=7&sentry_key=abc123&sentry_client=${encodeURIComponent(`${REPORTER.name}/${REPORTER.version}`)}`, 'an ordinary DSN gives /api/<project>/envelope/ on the same host, with the public key and protocol version 7');
  assert(parseDsn('https://abc123@errors.example.com:8443/base/path/42')?.endpoint.startsWith('https://errors.example.com:8443/base/path/api/42/envelope/?'), 'a port and a path in front of the project number are kept');
  assert(parseDsn('  https://abc123:secretpart@o1.ingest.sentry.io/7  ')?.publicKey === 'abc123' && !parseDsn('https://abc123:secretpart@o1.ingest.sentry.io/7').endpoint.includes('secretpart'), 'spaces around it are ignored and an old-style secret part is never sent');
  assert([undefined, null, '', '   ', 42, 'not a url', 'ftp://k@host/1', 'https://host/1', 'https://k@host/', 'https://k@host/project'].every((v) => parseDsn(v) === null), 'a missing, malformed, keyless or projectless DSN gives nothing to send to');

  console.log('\n[2] the stack');
  function innermost() { throw new TypeError('reading "id" of nothing'); }
  function middle() { innermost(); }
  let thrown; try { middle(); } catch (e) { thrown = e; }
  const frames = parseStack(thrown.stack);
  const last = frames.at(-1);
  assert(frames.length >= 3 && last.function === 'innermost' && frames.at(-2).function === 'middle', 'frames are listed oldest call first, with the line that threw last');
  assert(last.filename === fileURLToPath(import.meta.url) && Number.isInteger(last.lineno) && last.lineno > 0 && Number.isInteger(last.colno) && last.in_app === true, 'our own file is given as a plain path with line and column, and marked as our code');
  const mixed = parseStack([
    'Error: x',
    '    at handler (/var/task/api/clients/index.js:41:13)',
    '    at async Object.run (/var/task/node_modules/some-lib/index.js:7:3)',
    '    at new Thing (file:///var/task/api/_lib/a%20b.js:9:1)',
    '    at /var/task/api/_lib/json.js:88:5',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
    '    at async Promise.all (index 0)',
    '    at <anonymous>',
  ].join('\n'));
  const byFile = (f) => mixed.find((x) => x.filename === f);
  assert(mixed.at(-1).filename === '/var/task/api/clients/index.js' && mixed.at(-1).function === 'handler' && mixed.at(-1).lineno === 41 && mixed.at(-1).colno === 13 && mixed.at(-1).in_app === true, 'a named call in our code is read: file, function, line, column');
  assert(byFile('/var/task/node_modules/some-lib/index.js')?.in_app === false && byFile('/var/task/node_modules/some-lib/index.js').function === 'Object.run', 'a dependency is read and marked as not our code, with "async" dropped from the name');
  assert(byFile('/var/task/api/_lib/a b.js')?.function === 'Thing' && byFile('/var/task/api/_lib/json.js')?.function === undefined && byFile('/var/task/api/_lib/json.js').lineno === 88, 'file:// addresses, "new" and calls with no name are read');
  assert(byFile('node:internal/process/task_queues')?.in_app === false && byFile('node:internal/process/task_queues').lineno === 103 && byFile('index 0')?.in_app === false, 'Node\'s own frames are read and marked as not our code');
  assert(parseStack(undefined).length === 0 && parseStack('').length === 0 && parseStack('no frames here').length === 0 && parseStack(Array.from({ length: 400 }, (_, i) => `    at f${i} (/a.js:${i + 1}:1)`).join('\n')).length === 50, 'no stack gives no frames, and a very deep one is cut to 50');

  console.log('\n[3] anything can be attached without breaking the report');
  const loop = { name: 'loop' }; loop.self = loop; loop.list = [loop];
  const awkward = plain({ loop, big: 'x'.repeat(5000), n: NaN, inf: Infinity, id: 10n, when: new Date('2026-12-24T00:00:00Z'), bad: new Date('nope'), fn() {}, sym: Symbol('s'), buf: Buffer.alloc(2048), bytes: new Uint8Array(8), err: new RangeError('too far'), nothing: undefined, nil: null, deep: { a: { b: { c: { d: { e: 1 } } } } }, many: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i])), long: Array.from({ length: 200 }, (_, i) => i) });
  let asJson = ''; try { asJson = JSON.stringify(awkward); } catch { asJson = ''; }
  assert(asJson.length > 0 && asJson.length < 20000, 'loops, huge text, binary data, big numbers, functions and deep nesting all turn into small valid JSON');
  assert(awkward.loop.self === '[circular]' && awkward.big.length === 2003 && awkward.id === '10' && awkward.when === '2026-12-24T00:00:00.000Z' && awkward.bad === '[invalid date]' && awkward.buf === '[buffer 2048 bytes]' && awkward.err.message === 'too far' && awkward.long.length === 50 && Object.keys(awkward.many).length === 51, 'each awkward value is replaced by a short description of itself');
  const getter = {}; Object.defineProperty(getter, 'boom', { enumerable: true, get() { throw new Error('no'); } });
  assert(plain(getter).boom === '[unreadable]', 'a property that throws when read is noted, not fatal');

  console.log('\n[4] the event');
  const cause = new Error('connection refused');
  const outer = new Error('could not save the booking', { cause });
  const ev = buildEvent(outer, { tags: { request_id: 'abcd1234', workspace_id: 'ws-1', empty: '', none: null, ['x'.repeat(50)]: 'y'.repeat(500) }, user: { id: 77, email: 'someone@example.com' }, contexts: { request: { method: 'POST', url: '/api/bookings', userAgent: 'UA/1' }, extra: { loop }, trace: { trace_id: 'mine' } }, environment: 'preview' });
  assert(/^[0-9a-f]{32}$/.test(ev.event_id) && ev.platform === 'node' && ev.level === 'error' && ev.environment === 'preview' && typeof ev.timestamp === 'number' && Math.abs(ev.timestamp - Date.now() / 1000) < 5, 'it has a 32-character id, the node platform, error level, the environment and the time in seconds');
  assert(ev.exception.values.length === 2 && ev.exception.values[0].value === 'connection refused' && ev.exception.values[1].value === 'could not save the booking' && ev.exception.values[1].type === 'Error' && ev.exception.values[1].stacktrace.frames.length > 0 && ev.exception.values.every((v) => v.mechanism.type === 'generic' && v.mechanism.handled === true), 'the error is last and the error that caused it is listed before it, each with its stack');
  assert(ev.tags.request_id === 'abcd1234' && ev.tags.workspace_id === 'ws-1' && !('empty' in ev.tags) && !('none' in ev.tags) && Object.keys(ev.tags).every((k) => k.length <= 32) && Object.values(ev.tags).every((v) => v.length <= 200), 'tags are kept, empty ones dropped, and over-long ones cut to the service\'s limits');
  assert(JSON.stringify(ev.user) === '{"id":"77"}', 'only the account number is sent about the person, never their email');
  assert(ev.contexts.request.method === 'POST' && ev.contexts.request.url === '/api/bookings' && ev.contexts.extra.loop.self === '[circular]' && /^[0-9a-f]{32}$/.test(ev.contexts.trace.trace_id) && /^[0-9a-f]{16}$/.test(ev.contexts.trace.span_id) && ev.contexts.runtime.version === process.version, 'the request and extra details are attached, and a caller cannot overwrite the built-in trace details');
  assert(ev.sdk.name === REPORTER.name && !/sentry\.javascript/.test(JSON.stringify(ev.sdk)), 'it says honestly which code sent it and does not pose as the official library');
  const odd = [buildEvent('plain text'), buildEvent({ code: 'E1', detail: 'x' }), buildEvent(undefined), buildEvent(null), buildEvent(42)];
  assert(odd[0].exception.values[0].value === 'plain text' && /keys: code, detail/.test(odd[1].exception.values[0].value) && odd[1].contexts.thrown.code === 'E1' && odd[2].exception.values[0].value === 'undefined' && odd[3].exception.values[0].value === 'null' && odd[4].exception.values[0].value === '42' && odd.every((e) => e.exception.values.length === 1), 'text, a bare object, nothing at all and a number can each be reported');
  const selfCause = new Error('a'); selfCause.cause = selfCause;
  let chainEnd = new Error('0'); for (let i = 1; i < 30; i++) chainEnd = new Error(String(i), { cause: chainEnd });
  assert(buildEvent(selfCause).exception.values.length === 1 && buildEvent(chainEnd).exception.values.length <= 6 && buildEvent(chainEnd).exception.values.at(-1).value === '29', 'an error that is its own cause, or a very long chain of causes, cannot run away');
  const env = buildEnvelope(ev, new Date('2026-12-24T04:00:00.000Z'));
  const p = parts(env);
  assert(p.lines.length === 3 && p.header.event_id === ev.event_id && p.header.sent_at === '2026-12-24T04:00:00.000Z' && p.header.sdk.name === REPORTER.name && JSON.stringify(p.item) === '{"type":"event"}' && p.event.event_id === ev.event_id, 'the envelope is exactly three lines: header with the same id and the send time, an item of type "event", then the event');
  const multi = buildEnvelope(buildEvent(new Error('line one\nline two\u2028three')));
  assert(multi.split('\n').length === 3 && parts(multi).event.exception.values[0].value === 'line one\nline two\u2028three', 'a message with line breaks in it still makes three lines and arrives unchanged');

  console.log('\n[5] the same fields the official library sent for the same error');
  // Recorded from the official library (10.78.0) reporting one error with the
  // tags, user and contexts monitoring.js sets, to a local stand-in server.
  const official = {
    path: '/api/4507/envelope/',
    query: ['sentry_version', 'sentry_key', 'sentry_client'],
    version: '7',
    envelopeLines: 3,
    headerKeys: ['event_id', 'sent_at', 'sdk'],
    item: { type: 'event' },
    eventKeys: ['exception', 'event_id', 'level', 'platform', 'contexts', 'server_name', 'timestamp', 'environment', 'sdk', 'tags', 'user'],
    exceptionKeys: ['type', 'value', 'mechanism', 'stacktrace'],
    mechanism: { type: 'generic', handled: true },
    frameKeys: ['filename', 'function', 'lineno', 'colno', 'in_app'],
    contexts: ['trace', 'request', 'extra', 'runtime'],
    traceKeys: ['trace_id', 'span_id'],
  };
  const mine = buildEvent(thrown, { tags: { request_id: 'r', workspace_id: 'w' }, user: { id: 'u' }, contexts: { request: { method: 'POST', url: '/x', userAgent: 'UA' }, extra: { invoiceId: 'inv_1' } }, environment: 'production' });
  const mineEnv = parts(buildEnvelope(mine));
  const target = new URL(parseDsn(DSN).endpoint);
  assert(target.pathname === official.path && official.query.every((k) => target.searchParams.has(k)) && target.searchParams.get('sentry_version') === official.version && target.searchParams.get('sentry_key') === 'publickey123', 'same address and the same three query fields');
  assert(mineEnv.lines.length === official.envelopeLines && official.headerKeys.every((k) => k in mineEnv.header) && JSON.stringify(mineEnv.item) === JSON.stringify(official.item), 'same envelope header fields and item');
  assert(official.eventKeys.every((k) => k in mine), `every top-level field the library sent is present (missing: ${official.eventKeys.filter((k) => !(k in mine)).join(', ') || 'none'})`);
  const mv = mine.exception.values.at(-1);
  assert(official.exceptionKeys.every((k) => k in mv) && JSON.stringify(mv.mechanism) === JSON.stringify(official.mechanism) && mv.type === 'TypeError', 'same exception fields, mechanism and error type');
  assert(official.frameKeys.every((k) => k in mv.stacktrace.frames.at(-1)), 'same fields on a stack frame');
  assert(official.contexts.every((k) => k in mine.contexts) && official.traceKeys.every((k) => k in mine.contexts.trace), 'same contexts');

  console.log('\n[6] sending');
  _resetCrashReportPause();
  received.length = 0;
  const outcome = await sendCrashReport(thrown, { tags: { request_id: 'r1' } }, { dsn: DSN });
  const got = received[0];
  assert(outcome === 'sent' && received.length === 1 && got.method === 'POST' && got.url.startsWith('/api/4507/envelope/?') && got.url.includes('sentry_key=publickey123') && got.headers['content-type'] === 'application/x-sentry-envelope', 'one POST to the envelope address with the key and the envelope content type');
  assert(parts(got.body).event.exception.values.at(-1).value === 'reading "id" of nothing' && parts(got.body).event.tags.request_id === 'r1' && !got.headers.cookie && !got.headers.authorization, 'the body that arrives is the envelope, and no cookies or credentials go with it');
  received.length = 0;
  const offs = await Promise.all([sendCrashReport(thrown, {}, { dsn: '' }), sendCrashReport(thrown, {}, { dsn: 'nonsense' }), sendCrashReport(thrown, {}, { dsn: DSN, fetchImpl: null })]);
  assert(offs.every((o) => o === 'off') && received.length === 0, 'with no usable DSN nothing is sent');
  answer = { status: 400, headers: {}, body: '{"detail":"bad"}', delayMs: 0 };
  const refused = await sendCrashReport(thrown, {}, { dsn: DSN });
  answer = { status: 200, headers: {}, body: '{"id":"ok"}', delayMs: 0 };
  assert(refused === 'refused' && await sendCrashReport(thrown, {}, { dsn: DSN }) === 'sent', 'a refusal from the service is reported as such and does not stop the next report');
  const dead = await sendCrashReport(thrown, {}, { dsn: 'http://k@127.0.0.1:9/1' });
  const exploding = await sendCrashReport(thrown, {}, { dsn: DSN, fetchImpl: () => { throw new Error('socket'); } });
  const rejecting = await sendCrashReport(thrown, {}, { dsn: DSN, fetchImpl: () => Promise.reject(new Error('dns')) });
  assert(dead === 'failed' && exploding === 'failed' && rejecting === 'failed', 'an unreachable service, or a network call that throws, ends quietly as "failed"');
  const started = Date.now();
  const slow = await sendCrashReport(thrown, {}, { dsn: DSN, fetchImpl: (url, init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => reject(new Error('aborted'))); }) });
  assert(slow === 'failed' && Date.now() - started < 4000, `a service that never answers is given up on after a few seconds (${Date.now() - started} ms)`);

  console.log('\n[7] when the service says "too many"');
  _resetCrashReportPause();
  received.length = 0;
  answer = { status: 429, headers: { 'retry-after': '120' }, body: '{}', delayMs: 0 };
  const limited = await sendCrashReport(thrown, {}, { dsn: DSN });
  answer = { status: 200, headers: {}, body: '{"id":"ok"}', delayMs: 0 };
  const during = await sendCrashReport(thrown, {}, { dsn: DSN });
  assert(limited === 'paused' && during === 'paused' && received.length === 1, 'after a "too many" answer, later reports are held back instead of sent to be thrown away');
  _resetCrashReportPause();
  assert(await sendCrashReport(thrown, {}, { dsn: DSN }) === 'sent' && received.length === 2, 'once the pause is over, reports are sent again');

  console.log('\n[8] reportError, as the handlers call it');
  _resetCrashReportPause();
  received.length = 0;
  process.env.SENTRY_DSN = DSN;
  process.env.SENTRY_ENVIRONMENT = 'staging';
  const req = { method: 'PATCH', url: '/api/clients/abc?x=1', headers: { 'user-agent': 'TestAgent/2', 'x-request-id': 'req-from-edge-1' } };
  const t0 = Date.now();
  const returned = reportError(new Error('database went away'), { req, extra: { invoiceId: 'inv_9', loop }, workspaceId: 'ws-42', userId: 'user-7' });
  const took = Date.now() - t0;
  assert(returned === null && took < 50, `it returns at once without waiting for the network (${took} ms)`);
  assert(await waitFor(1), 'the report arrives at the service');
  const r = parts(received[0]?.body || '{}\n{}\n{}').event;
  assert(r.exception?.values.at(-1).value === 'database went away' && r.environment === 'staging' && r.tags?.request_id === 'req-from-edge-1' && r.tags.workspace_id === 'ws-42' && r.user?.id === 'user-7', 'with the error, the environment, the request id, the business and the account');
  assert(r.contexts?.request.method === 'PATCH' && r.contexts.request.url === '/api/clients/abc?x=1' && r.contexts.request.userAgent === 'TestAgent/2' && r.contexts.extra.invoiceId === 'inv_9', 'and the request and extra details the old report carried');
  received.length = 0;
  reportError(new Error('Unauthorized'));
  reportError(new Error('Bad request: missing name'));
  const named = new Error('nope'); named.name = 'Unauthorized';
  reportError(named);
  await sleep(300);
  assert(received.length === 0, 'expected refusals ("Unauthorized", "Bad request") are still never reported');
  received.length = 0;
  for (let i = 0; i < 30; i++) reportError(new Error('the same fault over and over'));
  await waitFor(20); await sleep(300);
  assert(received.length === 20, `one fault repeated 30 times is reported 20 times, as before (${received.length})`);
  received.length = 0;
  delete process.env.SENTRY_DSN;
  reportError(new Error('nobody is listening'), { req });
  await sleep(300);
  assert(received.length === 0, 'with SENTRY_DSN unset nothing is sent');
  process.env.SENTRY_DSN = 'http://k@127.0.0.1:9/1';
  let threw = false;
  try { reportError(new Error('service is down')); reportError(undefined); reportError({ odd: true }, { req: { headers: {} }, extra: { loop, when: new Date('nope') } }); } catch { threw = true; }
  await sleep(500);
  assert(!threw && unhandled.length === 0, 'an unreachable service or an odd thing to report never throws and leaves no unhandled failure behind');

  console.log('\n[9] the heavy library stays out of the functions');
  const files = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) { const full = path.join(dir, name); if (statSync(full).isDirectory()) walk(full); else if (/\.(js|mjs|cjs)$/.test(name)) files.push(full); } };
  walk(path.join(root, 'api'));
  const importers = files.filter((f) => /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"`]@sentry\//.test(readFileSync(f, 'utf8')));
  assert(files.length > 400 && importers.length === 0, `none of the ${files.length} files under api/ imports the crash-reporting library (${importers.map((f) => path.relative(root, f)).join(', ') || 'none'})`);
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert(!('@sentry/node' in (pkg.dependencies || {})) && !('@sentry/node' in (pkg.devDependencies || {})) && !Object.keys(lock.packages).some((k) => k.endsWith('node_modules/@sentry/node')), 'the server library is not installed at all');
  assert('@sentry/react' in pkg.dependencies, 'the browser library, which is bundled into the app once, is untouched');
  const mon = read('api/_lib/monitoring.js');
  assert(/import \{ sendCrashReport \} from '\.\/crashReport\.js';/.test(mon) && /console\.error\('\[monitoring\]'/.test(mon), 'monitoring.js uses the small sender and still writes every error to the function log first');
  const imports = [...read('api/_lib/crashReport.js').matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert(imports.length > 0 && imports.every((s) => s.startsWith('node:')), `the sender itself depends on nothing but Node (${imports.join(', ')})`);
} finally {
  console.error = realError;
  for (const [k, v] of [['SENTRY_DSN', savedEnv.dsn], ['SENTRY_ENVIRONMENT', savedEnv.env], ['VERCEL_ENV', savedEnv.vercel]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
}

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
