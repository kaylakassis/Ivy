// "Accept and continue" must never be left on "Saving".
//
// What happened: accepting is recorded by one server instance, and the app
// then asks another instance "does this person still need to accept?". That
// instance answered from a copy of the user record it had kept for a few
// seconds, said "yes", and the prompt stayed up with its button stuck.
//
//   [1] the server never asks again off an out-of-date copy
//   [2] the app closes the prompt on the server's "recorded"
//
// Run: node --import ./tests/bootstrap.mjs ./tests/terms-accept-stuck.test.mjs
import { readFileSync } from 'node:fs';

// Tests normally run with the server's few-second copy of user records
// switched off. This one is about that copy, so it runs with it on, as the
// live site does.
process.env.IVY_DISABLE_HOTCACHE = '0';

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { CURRENT_TERMS_VERSION: TV, CURRENT_PRIVACY_VERSION: PV, PRIOR_TERMS_VERSIONS, PRIOR_PRIVACY_VERSIONS } = await import('../api/_lib/legal.js');
const meHandler = (await import('../api/auth/me.js')).default;
const acceptHandler = (await import('../api/me/accept-terms.js')).default;

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const TAG = `stuck${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

function mkRes() { return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } }; }
const made = [];
async function mkUser(tag) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at, privacy_version, privacy_accepted_at)
    VALUES (${`${tag}.${TAG}@example.com`}, 'x', 'Owner', NOW(), ${PRIOR_TERMS_VERSIONS[0]}, NOW() - INTERVAL '5 days', ${PRIOR_PRIVACY_VERSIONS[0]}, NOW() - INTERVAL '5 days') RETURNING id`;
  made.push(u.rows[0].id);
  return { id: u.rows[0].id, cookie: `ivy_session=${signSession(u.rows[0].id)}` };
}
const me = async (u, query = { tv: TV, pv: PV }, extra = {}) => { const req = { method: 'GET', url: '/api/auth/me', query, headers: { host: 'localhost:3000', cookie: u.cookie, ...extra } }; const res = mkRes(); await meHandler(req, res); return res.body; };
const accept = async (u, body) => { const req = { method: 'POST', url: '/api/me/accept-terms', query: {}, body, headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json', cookie: u.cookie } }; const res = mkRes(); await acceptHandler(req, res); return res; };

async function main() {
  await ensureSchemaApplied();

  console.log('\n[1] the server never asks again off an out-of-date copy');
  const a = await mkUser('a');
  let r = await me(a);
  assert(r.terms.needsAcceptance === true && r.privacy.needsAcknowledgement === true, 'someone on the earlier documents is asked (and this server instance now holds a copy of their record)');
  // Another server instance records the acceptance: the saved record
  // changes, this instance's copy does not.
  await sql`UPDATE users SET terms_version = ${TV}, terms_accepted_at = NOW(), privacy_version = ${PV}, privacy_accepted_at = NOW() WHERE id = ${a.id}`;
  r = await me(a);
  assert(r.terms.needsAcceptance === false && r.terms.canDefer === false && r.terms.acceptedVersion === TV, `a second later, asked by an instance still holding the old copy: not asked again (${JSON.stringify({ n: r.terms.needsAcceptance, v: r.terms.acceptedVersion })})`);
  assert(r.privacy.needsAcknowledgement === false && r.privacy.acceptedVersion === PV, 'the same for the Privacy Policy');
  assert(r.user.terms_version === TV && !!r.terms.acceptedAt, 'and the account it reports carries the acceptance');
  r = await me(a);
  assert(r.terms.needsAcceptance === false, 'it stays that way on the next look');

  const b = await mkUser('b');
  await me(b);
  await sql`UPDATE users SET terms_version = ${TV}, terms_accepted_at = NOW() WHERE id = ${b.id}`;
  r = await me(b);
  assert(r.terms.needsAcceptance === false && r.privacy.needsAcknowledgement === true, 'only what was really accepted is cleared: Terms accepted, Privacy Policy still to acknowledge');

  const c = await mkUser('c');
  await me(c);
  const res = await accept(c, { version: TV, hipaaConfirmation: true });
  r = await me(c);
  assert(res.statusCode === 200 && !!res.body.acceptedAt && r.terms.needsAcceptance === false, 'the ordinary path: accept, then the next look says done');
  const rows = (await sql`SELECT document, version FROM legal_acceptances WHERE user_id = ${c.id} ORDER BY document`).rows.map((x) => `${x.document}:${x.version}`).join(' ');
  assert(/hipaa_confirmation:/.test(rows) && new RegExp(`terms:${TV}`).test(rows), `and the acceptance is on the permanent record (${rows})`);

  const d = await mkUser('d');
  r = await me(d);
  r = await me(d);
  assert(r.terms.needsAcceptance === true && r.terms.acceptedVersion === PRIOR_TERMS_VERSIONS[0], 'someone who has not accepted is still asked, every time');
  r = await me(d, {}, { 'x-client-platform': 'ios' });
  assert(r.terms.needsAcceptance === false && r.privacy.needsAcknowledgement === false, 'an older iPhone app is still not asked (it could not show the current documents)');

  console.log('\n[2] the app closes the prompt on the server\'s "recorded"');
  const auth = read('src/lib/auth.jsx');
  const fn = auth.slice(auth.indexOf('const acceptCurrentTerms = useCallback'), auth.indexOf('const acknowledgePrivacy = useCallback'));
  assert(/const done = await api\.post\('\/me\/accept-terms', \{ version: CURRENT_TERMS_VERSION, hipaaConfirmation: hipaaConfirmation === true \}, \{ timeoutMs: ACCEPT_TIMEOUT_MS \}\);/.test(fn)
    && /setTerms\(\(t\) => \(t \? \{ \.\.\.t, needsAcceptance: false, canDefer: false, acceptedVersion: CURRENT_TERMS_VERSION/.test(fn), 'once the server confirms, the prompt is marked done straight away');
  assert(fn.indexOf('setTerms(') < fn.indexOf('refresh()') && !/await refresh\(\)/.test(fn), 'closing it does not wait on a second look at the account');
  assert(fn.indexOf("await api.post('/me/accept-terms', { version") < fn.indexOf('setTerms('), 'and it is only marked done after the server has recorded it, never before');
  assert(/if \(privacyDone\) setPrivacy\(/.test(fn), 'the Privacy Policy is marked done only if that was recorded too');
  assert(/recorded\.current = \{ userId: user\?\.id \|\| null, terms: CURRENT_TERMS_VERSION,/.test(fn) && /if \(mine && t\?\.needsAcceptance && recorded\.current\.terms === t\.currentVersion\) \{/.test(auth)
    && !/setTerms\(r\.terms/.test(auth) && (auth.match(/applyLegal\(r\);/g) || []).length === 3, 'a later answer that is out of date cannot put the prompt back up for what this person just accepted');
  assert(/setTerms\(null\); setPrivacy\(null\);\s*recorded\.current = \{ userId: null, terms: null, privacy: null \};/.test(auth) && /const mine = recorded\.current\.userId && recorded\.current\.userId === r\?\.user\?\.id;/.test(auth), 'that memory belongs to one person and is wiped at sign out, so it never answers for anyone else');
  const ack = auth.slice(auth.indexOf('const acknowledgePrivacy = useCallback'), auth.indexOf('return (', auth.indexOf('const acknowledgePrivacy = useCallback')));
  assert(/timeoutMs: ACCEPT_TIMEOUT_MS/.test(ack) && /setPrivacy\(\(p\) => \(p \? \{ \.\.\.p, needsAcknowledgement: false/.test(ack) && !/await refresh\(\)/.test(ack), 'the Privacy Policy notice works the same way');
  assert(/const ACCEPT_TIMEOUT_MS = 20000;/.test(auth), 'a server that does not answer gives an error after 20 seconds, not an endless wait');
  const modal = read('src/components/TermsAcceptModal.jsx');
  assert(/catch \(e\) \{ setErr\(e\.message \|\| 'Could not record acceptance\.'\); \}\s*(\/\/[^\n]*\n\s*)?finally \{ setBusy\(false\); \}/.test(modal), 'whatever happens, the button is let go of: it cannot stay on "Saving"');
  assert(/finally \{ setBusy\(false\); \}/.test(read('src/components/PrivacyUpdateNotice.jsx')), 'the same on the Privacy Policy notice');
  const meSrc = read('api/auth/me.js');
  assert(/if \(wouldAsk\) \{/.test(meSrc) && /SELECT terms_version, terms_accepted_at, privacy_version, privacy_accepted_at\s+FROM users WHERE id = \$\{user\.id\}/.test(meSrc) && /invalidateUserCache\(user\.id\);/.test(meSrc), 'the server checks the saved record only when it is about to ask, and drops its old copy when it was wrong');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of made) {
    await sql`DELETE FROM legal_acceptances WHERE user_id = ${id}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
