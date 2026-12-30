// What a test process may send to the outside world: nothing.
//
// tests/bootstrap.mjs installs this before any test code runs. From then on
// a request to any host other than this machine is answered here:
//
//   - The email provider gets a successful answer, and the email is kept in
//     `outbound.emails`. The test key is fake, so before this existed every
//     email a test triggered went to the real provider and came back refused:
//     about 200 real requests a run, and every send "failed".
//   - A host the test has given an answer for (`outbound.answer`) gets it.
//   - Anything else is refused the way a dead network would refuse it, is
//     listed in `outbound.unanswered`, and fails the suite when it ends, with
//     a line saying which host. A test that reaches a service must say what
//     that service answers; otherwise it is testing whatever the internet
//     did that minute. It also means a test run on a machine that happens to
//     hold real keys cannot email or charge anyone.
//
//   import { outbound } from './_lib/outbound.mjs';
//   outbound.emails.find((m) => m.to.includes(address))
//   outbound.refuseEmail = true;            // the provider's "bad key" answer
//   outbound.answer('api.stripe.com', (url, init) => ({ status: 401, body: { error: { message: 'Invalid API Key' } } }));
//   outbound.calls.filter((c) => c.host === 'api.stripe.com')
//
// A test that assigns its own globalThis.fetch replaces all of this for as
// long as its function is in place, exactly as before. One that saves "the
// original" and puts it back gets this, not the open network.
//
// TEST_ALLOW_NETWORK=1 lets unanswered hosts through, for the rare script
// that is meant to talk to a real service. Email is still answered here.
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const EMAIL_HOST = 'api.resend.com';

// Kept on globalThis so there is one set of lists however this file is
// reached (the bootstrap's import and a test's import are the same module,
// but nothing should depend on that).
const state = globalThis.__ivyTestOutbound ||= {
  emails: [],
  calls: [],
  unanswered: [],
  answers: new Map(),
  refuseEmail: false,
  installed: false,
};

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

export const outbound = {
  // Every email handed to the provider in this process, oldest first:
  // { to: [...], subject, html, text, raw } (raw is the request as sent).
  get emails() { return state.emails; },
  // Every request to another machine: { host, path, method }.
  get calls() { return state.calls; },
  // Requests nothing answered. Not empty at the end = the suite fails.
  get unanswered() { return state.unanswered; },
  get refuseEmail() { return state.refuseEmail; },
  set refuseEmail(v) { state.refuseEmail = Boolean(v); },
  // fn(url, init) returns { status?, body? } (or a promise of one), sent
  // back as JSON. Pass null to take the answer away again.
  answer(host, fn) {
    if (fn) state.answers.set(host, fn); else state.answers.delete(host);
  },
};

export function installOutbound() {
  if (state.installed) return;
  state.installed = true;
  const networkFetch = globalThis.fetch;

  globalThis.fetch = async function testFetch(input, init) {
    let url;
    try { url = new URL(typeof input === 'string' ? input : input?.url ?? String(input)); } catch { return networkFetch(input, init); }
    if (!/^https?:$/.test(url.protocol) || LOCAL.has(url.hostname)) return networkFetch(input, init);

    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    state.calls.push({ host: url.hostname, path: url.pathname, method });

    // A test's own answer comes first, the email provider included.
    const answer = state.answers.get(url.hostname);
    if (answer) {
      const r = (await answer(url, init || {})) || {};
      return json(r.status ?? 200, r.body ?? {});
    }

    if (url.hostname === EMAIL_HOST) {
      if (state.refuseEmail) return json(401, { statusCode: 401, name: 'validation_error', message: 'API key is invalid' });
      if (url.pathname === '/emails' && method === 'POST') {
        let raw = {};
        try { raw = JSON.parse(String(init?.body ?? '')); } catch { /* not JSON: keep the empty object */ }
        state.emails.push({ to: [].concat(raw.to || []), subject: raw.subject || '', html: raw.html || '', text: raw.text || '', raw });
        return json(200, { id: `test_email_${state.emails.length}` });
      }
      // Anything else the provider offers (the admin "domain status" lookup):
      // what an account with nothing set up returns.
      return json(200, { data: [] });
    }

    if (process.env.TEST_ALLOW_NETWORK === '1') return networkFetch(input, init);

    state.unanswered.push(`${method} ${url.hostname}${url.pathname}`);
    // The same shape fetch gives when the network is down, so the code under
    // test takes its real "could not reach it" path.
    throw new TypeError('fetch failed', {
      cause: new Error(`tests do not reach the internet: nothing answers ${url.hostname} (see tests/_lib/outbound.mjs)`),
    });
  };

  // The suites end with process.exit(), so this is the one place every one
  // of them passes through. A suite that otherwise passed still fails here.
  process.on('exit', () => {
    if (!state.unanswered.length) return;
    const hosts = [...new Set(state.unanswered)];
    console.log(`\n  ✗ this suite tried to reach the internet ${state.unanswered.length} time(s): ${hosts.slice(0, 8).join(', ')}`);
    console.log('    Give the host an answer with outbound.answer(host, fn) from tests/_lib/outbound.mjs.');
    if (!process.exitCode) process.exitCode = 1;
  });
}
