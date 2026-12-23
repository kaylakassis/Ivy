// Requests that cannot be read are refused cleanly.
//
// Every endpoint reads its input through readBody (api/_lib/body.js).
// Input it could not use came back as a generic "server error" (500) and
// was reported as a fault of ours: a body over the size limit, JSON that
// does not parse, a JSON value that is not an object. One shape (a JSON
// "null" body, which the host hands over already read) made the reader
// wait for the end of a stream that had already ended.
//
//   [1] ordinary input reads exactly as before
//   [2] a number, true/false or a list is refused (400), however it arrives
//   [3] JSON that does not parse is refused (400), also when the host's own
//       parser is the one that objects
//   [4] over 4 MB is refused (413)
//   [5] a body the host has already read to the end returns at once
//   [6] a request cut off part-way, or one that never finishes, is refused
//       instead of waiting forever
//   [7] through a real endpoint: the answer is 400 or 413 with a plain
//       message, not "server error", and nothing is changed
//
// Run: node --import ./tests/bootstrap.mjs ./tests/request-body.test.mjs
import { Readable, PassThrough } from 'node:stream';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { readBody, readRawBody } from '../api/_lib/body.js';
import walkthrough from '../api/me/walkthrough.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HUNG = Symbol('hung');
const within = (p, ms = 1500) => Promise.race([p, sleep(ms).then(() => HUNG)]);
// The outcome of reading: the value, or the refusal's code and status.
const outcome = async (req, opts) => {
  try { return { value: await within(readBody(req, opts)) }; } catch (e) { return { code: e.code, status: e.status, message: e.message }; }
};
const stream = (text, extra = {}) => Object.assign(Readable.from(text === '' ? [] : [Buffer.from(text)]), { method: 'POST', url: '/api/test', query: {}, headers: {}, ...extra });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const plain = (m) => typeof m === 'string' && m.length > 0 && !/[—–]/.test(m) && !/exceeded|bytes|JSON|stack|Unexpected token/i.test(m);

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, req: { method: 'POST', url: '/api/me/walkthrough' }, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}

async function run() {
  await ensureSchemaApplied();
  const origErr = console.error; const origWarn = console.warn;
  const errors = [];
  console.error = (...a) => { errors.push(a.join(' ')); }; console.warn = () => {};
  const userIds = [];
  try {
    console.log('\n[1] ordinary input reads as before');
    assert(same((await outcome({ body: { a: 1, b: [2] } })).value, { a: 1, b: [2] }), 'an object the host already parsed');
    assert(same((await outcome({ body: '{"a":1}' })).value, { a: 1 }), 'JSON that arrived as text');
    assert(same((await outcome({ body: 'hello there' })).value, {}), 'text that is not JSON reads as nothing sent');
    assert(same((await outcome({ body: '' })).value, {}), 'an empty text body reads as nothing sent');
    assert(same((await outcome(stream('{"a":{"b":2}}'))).value, { a: { b: 2 } }), 'JSON read from the request stream');
    assert(same((await outcome(stream(''))).value, {}), 'an empty stream reads as nothing sent');
    assert(same((await outcome({})).value, {}), 'a request with no body and no stream reads as nothing sent');
    const buf = Buffer.from('raw');
    assert((await outcome({ body: buf })).value === buf, 'raw bytes the host passed through are handed on untouched');

    console.log('\n[2] a value that is not an object');
    for (const [label, req] of [
      ['a number, already parsed', { body: 5 }], ['true, already parsed', { body: true }], ['a list, already parsed', { body: [1, 2] }],
      ['a number, as text', { body: '5' }], ['a list, as text', { body: '[{"a":1}]' }], ['a quoted string, as text', { body: '"x"' }],
      ['a list, from the stream', stream('[1,2,3]')], ['false, from the stream', stream('false')],
    ]) {
      const o = await outcome(req);   // eslint-disable-line no-await-in-loop
      assert(o.code === 'invalid_body' && o.status === 400 && plain(o.message), `${label}: refused with 400 (${o.code || JSON.stringify(o.value)})`);
    }
    const nulls = [await outcome({ body: null }), await outcome({ body: 'null' }), await outcome(stream('null'))];
    assert(nulls.every((o) => same(o.value, {})), 'null means nothing was sent: it reads as {} however it arrives');

    console.log('\n[3] JSON that does not parse');
    let o = await outcome(stream('{"a": 1,'));
    assert(o.code === 'invalid_json' && o.status === 400 && plain(o.message), `from the stream: refused with 400 (${o.code})`);
    const hostThrows = { get body() { const e = new Error('Invalid JSON'); e.statusCode = 400; throw e; } };
    o = await outcome(hostThrows);
    assert(o.code === 'invalid_json' && o.status === 400, `when the host's own parser objects: refused with 400 (${o.code})`);

    console.log('\n[4] over the size limit');
    const big = 'x'.repeat(4 * 1024 * 1024 + 10);
    o = await outcome({ body: `{"a":"${big}"}` });
    assert(o.code === 'payload_too_large' && o.status === 413, `as text: refused with 413 (${o.code})`);
    o = await outcome(stream(`{"a":"${big}"}`));
    assert(o.code === 'payload_too_large' && o.status === 413, `from the stream: refused with 413 (${o.code})`);
    o = await outcome({ body: `{"a":"${'x'.repeat(1024 * 1024)}"}` });
    assert(o.value?.a?.length === 1024 * 1024, 'one megabyte is still read');

    console.log('\n[5] a body the host has already read to the end');
    const spent = stream('{"a":1}');
    for await (const chunk of spent) { void chunk; }
    assert(spent.readableEnded === true, '(the stream has ended)');
    o = await outcome(spent);
    assert(o.value !== HUNG && same(o.value, {}), `returns at once as nothing sent (${o.value === HUNG ? 'still waiting after 1.5 seconds' : 'returned'})`);
    const spentRaw = stream('abc');
    for await (const chunk of spentRaw) { void chunk; }
    const raw = await within(readRawBody(spentRaw));
    assert(raw === '', `the raw reader used by webhooks does the same (${raw === HUNG ? 'still waiting' : 'returned'})`);
    assert(await within(readRawBody(stream('payload=1'))) === 'payload=1', 'and still reads a webhook body that has not been read');

    console.log('\n[6] a request that never finishes');
    const cut = Object.assign(new PassThrough(), { method: 'POST', headers: {} });
    const reading = outcome(cut);
    cut.write('{"a":');
    cut.destroy();
    o = await reading;
    assert(o.code === 'body_aborted' && o.status === 400, `cut off part-way: refused (${o.code || 'still waiting'})`);
    const slow = Object.assign(new PassThrough(), { method: 'POST', headers: {} });
    slow.write('{"a":');
    o = await outcome(slow, { timeoutMs: 300 });
    assert(o.code === 'body_timeout' && o.status === 408 && plain(o.message), `never finishing: refused with 408 after the wait (${o.code || 'still waiting'})`);
    slow.destroy();

    console.log('\n[7] through a real endpoint');
    const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
      VALUES (${`body-${Date.now()}@example.com`}, 'x', 'Body Test', NOW()) RETURNING id`).rows[0].id;
    userIds.push(uid);
    const headers = { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie: `ivy_session=${signSession(uid)}` };
    const post = async (req) => { const r = mockRes(); await walkthrough(req, r); return r; };
    const stamped = async () => !!(await sql`SELECT walkthrough_completed_at AS at FROM users WHERE id = ${uid}`).rows[0].at;
    errors.length = 0;
    let r = await post(stream(`{"completed":true,"pad":"${big}"}`, { headers, url: '/api/me/walkthrough' }));
    assert(r.statusCode === 413 && r.body?.code === 'payload_too_large' && r.body?.error === 'That request is too large.', `too large: 413 with a plain message (${r.statusCode} "${r.body?.error}")`);
    r = await post(stream('{"completed": tru', { headers, url: '/api/me/walkthrough' }));
    assert(r.statusCode === 400 && r.body?.code === 'invalid_json' && plain(r.body?.error), `malformed: 400 with a plain message (${r.statusCode} "${r.body?.error}")`);
    r = await post({ method: 'POST', url: '/api/me/walkthrough', query: {}, headers, body: [{ completed: true }] });
    assert(r.statusCode === 400 && r.body?.code === 'invalid_body', `a list where an object belongs: 400 (${r.statusCode})`);
    assert(!(await stamped()), 'none of the refused requests changed anything');
    assert(!errors.some((e) => /server error/i.test(e)), 'and none was logged as a server error');
    r = await post({ method: 'POST', url: '/api/me/walkthrough', query: {}, headers, body: { completed: true } });
    assert(r.statusCode === 200 && await stamped(), `a normal request still works (${r.statusCode})`);
  } finally {
    console.error = origErr; console.warn = origWarn;
    for (const id of userIds) {
      await sql`DELETE FROM rate_limits WHERE key = ${`writes:${id}`}`.catch(() => {});   // eslint-disable-line no-await-in-loop
      await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});   // eslint-disable-line no-await-in-loop
    }
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
