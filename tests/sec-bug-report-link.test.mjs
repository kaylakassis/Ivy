// A bug report's "page" is supplied by the sender and shown to operators.
// It is kept only when it is a page of Ivy itself (or the phone app's own
// address, which is never made a link), and it is only ever a link when
// it is an https page on Ivy's own domain: in the email to admins and on
// the Admin screen (reports saved before this check can hold anything).
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-bug-report-link.test.mjs
process.env.SUPER_ADMIN_EMAIL = `bug-admin-${Date.now()}@example.com`;

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import bugHandler from '../api/bug-reports.js';
import * as publicUrl from '../src/lib/publicUrl.js';
import { outbound } from './_lib/outbound.mjs';

// Before the check existed the Admin screen made every stored address a link.
const isIvyWebPage = publicUrl.isIvyWebPage || ((u) => Boolean(u));

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
let ipN = 0;
const S = Date.now();
const users = [];

async function report(cookie, title, url) {
  const res = mkRes();
  await bugHandler({ method: 'POST', url: '/api/bug-reports', query: {}, body: { title, url, severity: 'minor' },
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-forwarded-for': `198.51.100.${(ipN++ % 200) + 1}`, cookie } }, res);
  let stored = null;
  if (res.body?.id) stored = (await sql`SELECT url FROM bug_reports WHERE id = ${res.body.id}`).rows[0]?.url ?? null;
  // The admin email is sent after the answer; wait for it.
  let mail = null;
  for (let i = 0; i < 40 && !mail; i++) {
    mail = outbound.emails.find((m) => m.subject.includes(title)) || null;
    if (!mail) await new Promise((r) => setTimeout(r, 50));
  }
  return { res, stored, html: mail?.html || '' };
}

async function run() {
  await ensureSchemaApplied();
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`bug-${S}@example.com`}, 'x', 'Reporter', NOW()) RETURNING id`;
  users.push(u.rows[0].id);
  const cookie = `ivy_session=${signSession(u.rows[0].id)}`;

  console.log('\n[1] a stranger\'s address is not kept and never becomes a link');
  let r = await report(cookie, `Evil ${S}`, 'https://evil.example/ivy-login');
  assert(r.res.statusCode === 201, `the report itself is still accepted (${r.res.statusCode})`);
  assert(r.stored === null, `the address is not stored (${r.stored})`);
  assert(r.html && !r.html.includes('evil.example'), 'the email to admins does not carry it');
  r = await report(cookie, `Lookalike ${S}`, 'https://joinivy.ai.evil.example/x');
  assert(r.stored === null && !r.html.includes('evil.example'), 'a look-alike host is dropped too');
  r = await report(cookie, `Userinfo ${S}`, 'https://joinivy.ai@evil.example/x');
  assert(r.stored === null && !r.html.includes('evil.example'), 'an address with a name before the host is dropped');
  r = await report(cookie, `Script ${S}`, 'javascript:alert(1)');
  assert(r.stored === null && !r.html.includes('javascript:'), 'a script address is dropped');
  r = await report(cookie, `Plain ${S}`, 'http://joinivy.ai/dashboard');
  assert(r.stored === null, 'plain http is dropped');

  console.log('\n[2] Ivy\'s own pages are kept and linked');
  r = await report(cookie, `Own ${S}`, 'https://joinivy.ai/calendar?view=week');
  assert(r.stored === 'https://joinivy.ai/calendar?view=week', `kept as sent (${r.stored})`);
  assert(r.html.includes('<a href="https://joinivy.ai/calendar?view=week"'), 'linked in the email');
  r = await report(cookie, `Www ${S}`, 'https://www.joinivy.ai/pricing');
  assert(r.stored === 'https://www.joinivy.ai/pricing', 'the www host counts as Ivy');

  console.log('\n[3] the phone app\'s own address is kept as text, not a link');
  r = await report(cookie, `App ${S}`, 'capacitor://localhost/clients');
  assert(r.stored === 'capacitor://localhost/clients', `kept (${r.stored})`);
  assert(r.html.includes('capacitor://localhost/clients') && !r.html.includes('href="capacitor:'), 'shown as plain text in the email');

  console.log('\n[4] the Admin screen links only Ivy\'s own pages');
  assert(isIvyWebPage('https://joinivy.ai/calendar') && isIvyWebPage('https://www.joinivy.ai/x?y=1'), 'own pages are links');
  assert(!isIvyWebPage('https://evil.example/ivy-login'), 'a stranger\'s address is not');
  assert(!isIvyWebPage('https://joinivy.ai.evil.example/'), 'a look-alike host is not');
  assert(!isIvyWebPage('https://joinivy.ai@evil.example/'), 'a name before the host is not');
  assert(!isIvyWebPage('javascript:alert(1)') && !isIvyWebPage('http://joinivy.ai/') && !isIvyWebPage('capacitor://localhost/x'), 'script, plain http and the app address are not');
  assert(!isIvyWebPage('https://attacker.vercel.app/'), 'someone else\'s hosted app is not');
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
