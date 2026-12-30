// The second half of a sign-up, for tests that need a finished account.
//
// Sign-up never signs anyone in: it answers "check your email" and the
// account is finished from the link in that email (api/auth/signup.js,
// api/auth/verify-email.js). A test that wants a signed-in person signs up
// the way the website does (confirmFirst: true), then calls finishSignup
// with the ticket from that answer, which is what opening the link in the
// same browser does.
//
//   const r = await call(signupHandler, { ...form, confirmFirst: true });   // 202 { checkEmail, ticket }
//   const done = await finishSignup({ email, ticket: r.body.ticket });
//   done.cookie        // 'ivy_session=...' for the next request's cookie header
//   done.sessionToken  // the bare token (Authorization: Bearer ...)
//   done.body.user     // the finished account
//
// Without a ticket, pass the password: the address is confirmed (as when
// the link is opened on another device) and nobody is signed in.
import { sql } from '../../api/_lib/db.js';
import { createToken, KIND_VERIFY } from '../../api/_lib/tokens.js';
import verifyHandler from '../../api/auth/verify-email.js';

let ipN = 1;

export async function finishSignup({ email, ticket, password, headers = {}, ip } = {}) {
  const { rows } = await sql`SELECT id FROM users WHERE LOWER(email) = ${String(email || '').toLowerCase()} AND deleted_at IS NULL`;
  if (!rows[0]) throw new Error(`finishSignup: no account for ${email}`);
  const token = await createToken({ userId: rows[0].id, kind: KIND_VERIFY, ttlMinutes: 60 });
  const host = headers.host || 'localhost:3001';
  const req = {
    method: 'POST', url: '/api/auth/verify-email', query: {},
    body: { token, ticket: ticket || undefined, password: password || undefined },
    headers: {
      host, origin: `${/^localhost|^127\./.test(host) ? 'http' : 'https'}://${host}`,
      'x-real-ip': ip || `203.0.113.${(ipN++ % 250) + 1}`, 'content-type': 'application/json', ...headers,
    },
  };
  const res = {
    statusCode: 200, headers: {}, body: null,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; },
  };
  res.req = req;
  await verifyHandler(req, res);
  const set = [].concat(res.headers['set-cookie'] || []).find((c) => /^ivy_session=[^;]+/.test(c) && !/Max-Age=0/.test(c)) || '';
  const cookie = set ? set.split(';')[0] : '';
  return {
    statusCode: res.statusCode, body: res.body, res, userId: rows[0].id,
    cookie, sessionToken: cookie ? cookie.slice('ivy_session='.length) : '',
  };
}
