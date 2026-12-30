// Nothing a test does leaves this machine (tests/_lib/outbound.mjs, installed
// by tests/bootstrap.mjs). Before this, every email a test triggered went to
// the real email provider with a fake key and came back refused, and three
// suites quietly called Stripe, the assistant's provider and a map service.
//
// Run: node --import ./tests/bootstrap.mjs tests/outbound.test.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { outbound } from './_lib/outbound.mjs';
import { sendEmail } from '../api/_lib/email.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP = path.join(HERE, 'bootstrap.mjs');

// A throwaway suite run the way tests/run-all.mjs runs one.
function runSuite(source, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ivy-outbound-'));
  const file = path.join(dir, 'probe.test.mjs');
  fs.writeFileSync(file, source);
  try {
    const r = spawnSync(process.execPath, ['--import', BOOTSTRAP, file], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n[1] an email the app sends is answered here, and kept');
{
  const before = outbound.emails.length;
  const r = await sendEmail({ to: 'someone@example.com', subject: 'Outbound check', html: '<p>Hello there</p>' });
  const got = outbound.emails.slice(before);
  assert(typeof r?.id === 'string' && r.id.startsWith('test_email_'), `the send succeeds with the stand-in's id (${r?.id})`);
  assert(got.length === 1 && got[0].subject === 'Outbound check' && got[0].to.includes('someone@example.com'), 'the email is kept as it was sent');
  assert(/Hello there/.test(got[0].html) && typeof got[0].raw.from === 'string', 'body and sender are readable from it');
  const call = outbound.calls.at(-1);
  assert(call.host === 'api.resend.com' && call.path === '/emails' && call.method === 'POST', 'the request is in the list of calls');
  assert(outbound.unanswered.length === 0, 'and it is not counted as reaching the internet');
}

console.log('\n[2] a test can make the provider refuse');
{
  const before = outbound.emails.length;
  outbound.refuseEmail = true;
  let err = null;
  try { await sendEmail({ to: 'someone@example.com', subject: 'Refused', html: '<p>x</p>' }); } catch (e) { err = e; }
  outbound.refuseEmail = false;
  assert(err && /^Resend 401/.test(err.message) && /API key is invalid/.test(err.message), `the send fails with the provider's "bad key" answer (${err?.message?.slice(0, 40)})`);
  assert(outbound.emails.length === before, 'nothing is kept as sent');
  const again = await sendEmail({ to: 'someone@example.com', subject: 'After', html: '<p>x</p>' });
  assert(again?.id && outbound.emails.length === before + 1, 'switched off again, sends work');
}

console.log('\n[3] the provider\'s other endpoints answer like an empty account');
{
  const r = await fetch('https://api.resend.com/domains', { headers: { Authorization: 'Bearer x' } });
  const body = await r.json();
  assert(r.status === 200 && Array.isArray(body.data) && body.data.length === 0, 'domain list: 200 with no domains');
}

console.log('\n[4] a test gives another host its answer');
{
  let seen = null;
  outbound.answer('api.stripe.com', (url, init) => { seen = { path: url.pathname, method: init.method, body: String(init.body || '') }; return { status: 402, body: { error: { code: 'card_declined' } } }; });
  const r = await fetch('https://api.stripe.com/v1/charges', { method: 'POST', body: 'amount=100' });
  const body = await r.json();
  assert(r.status === 402 && body.error.code === 'card_declined', 'the answer comes back as given, as JSON');
  assert(seen?.path === '/v1/charges' && seen.method === 'POST' && seen.body === 'amount=100', 'and the handler saw the request');
  outbound.answer('api.stripe.com', () => ({}));
  const plain = await fetch('https://api.stripe.com/v1/balance');
  assert(plain.status === 200 && JSON.stringify(await plain.json()) === '{}', 'no status or body given: 200 and an empty object');
  outbound.answer('api.resend.com', () => ({ status: 429, body: { message: 'slow down' } }));
  const mail = await fetch('https://api.resend.com/emails', { method: 'POST', body: '{}' });
  outbound.answer('api.resend.com', null);
  assert(mail.status === 429, 'a test\'s own answer for the email provider wins over the built-in one');
  outbound.answer('api.stripe.com', null);
  assert(outbound.unanswered.length === 0, 'none of this counted as reaching the internet');
}

console.log('\n[5] this machine is not "outside"');
{
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ here: req.url })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const callsBefore = outbound.calls.length;
  const a = await (await fetch(`http://127.0.0.1:${port}/a`)).json();
  const b = await (await fetch(`http://localhost:${port}/b`)).json();
  await new Promise((r) => server.close(r));
  assert(a.here === '/a' && b.here === '/b', 'requests to 127.0.0.1 and localhost reach the local server');
  assert(outbound.calls.length === callsBefore, 'and are not listed as outside calls');
}

console.log('\n[6] a test that swaps fetch and puts it back still has the stand-in');
{
  const saved = globalThis.fetch;
  globalThis.fetch = async () => new Response('mine', { status: 418 });
  const mine = await fetch('https://api.resend.com/emails', { method: 'POST', body: '{}' });
  globalThis.fetch = saved;
  const before = outbound.emails.length;
  await sendEmail({ to: 'someone@example.com', subject: 'Restored', html: '<p>x</p>' });
  assert(mine.status === 418, 'its own function is used while in place');
  assert(outbound.emails.length === before + 1, 'afterwards emails are answered here again');
}

console.log('\n[7] a suite that reaches an unanswered host fails, even if every check passed');
{
  const r = runSuite(`
    let caught = null;
    try { await fetch('https://internet.invalid/v1/thing', { method: 'POST' }); } catch (e) { caught = e; }
    console.log('CAUGHT', caught?.name, caught?.message, '|', caught?.cause?.message);
    console.log('PASS: 1 passed, 0 failed');
    process.exit(0);
  `);
  assert(/CAUGHT TypeError fetch failed \| tests do not reach the internet: nothing answers internet\.invalid/.test(r.out), 'the request fails like a dead network, and the reason names the host');
  assert(r.status === 1, `the suite exits as failed although it called process.exit(0) (exit ${r.status})`);
  assert(/tried to reach the internet 1 time\(s\): POST internet\.invalid\/v1\/thing/.test(r.out) && /outbound\.answer\(host, fn\)/.test(r.out), 'and says which request, and how to answer it');
}

console.log('\n[8] the same suite passes once the host is answered, and a clean suite is left alone');
{
  const answered = runSuite(`
    import { outbound } from ${JSON.stringify(path.join(HERE, '_lib', 'outbound.mjs'))};
    outbound.answer('internet.invalid', () => ({ body: { ok: true } }));
    const r = await fetch('https://internet.invalid/v1/thing', { method: 'POST' });
    console.log('GOT', r.status, JSON.stringify(await r.json()));
    process.exit(0);
  `);
  assert(answered.status === 0 && /GOT 200 \{"ok":true\}/.test(answered.out) && !/tried to reach the internet/.test(answered.out), `answered host: exit 0, no complaint (exit ${answered.status})`);
  const clean = runSuite(`
    const { sendEmail } = await import(${JSON.stringify(path.join(HERE, '..', 'api', '_lib', 'email.js'))});
    const r = await sendEmail({ to: 'a@example.com', subject: 's', html: '<p>x</p>' });
    console.log('SENT', r.id);
    process.exit(0);
  `);
  assert(clean.status === 0 && /SENT test_email_1/.test(clean.out), `a suite that only sends email: exit 0 (exit ${clean.status})`);
  const failing = runSuite(`
    try { await fetch('https://internet.invalid/'); } catch { /* ignored on purpose */ }
    process.exit(3);
  `);
  assert(failing.status === 3, `a suite already failing keeps its own exit code (exit ${failing.status})`);
}

console.log('\n[9] with a real key in the environment, a test still cannot send');
{
  const r = runSuite(`
    const { sendEmail } = await import(${JSON.stringify(path.join(HERE, '..', 'api', '_lib', 'email.js'))});
    const { outbound } = await import(${JSON.stringify(path.join(HERE, '_lib', 'outbound.mjs'))});
    const out = await sendEmail({ to: 'a@example.com', subject: 's', html: '<p>x</p>' });
    console.log('SENT', out.id, 'KEPT', outbound.emails.length);
    process.exit(0);
  `, { RESEND_API_KEY: 're_looks_like_a_live_key' });
  assert(r.status === 0 && /SENT test_email_1 KEPT 1/.test(r.out), 'the send is answered here whatever the key is');
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
