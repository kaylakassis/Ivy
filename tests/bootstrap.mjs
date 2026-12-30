// Bootstraps test env: registers the Neon→pg loader hook + sets env.
// Tests are invoked via `node --import ./tests/bootstrap.mjs ...`.
import { register } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { installOutbound } from './_lib/outbound.mjs';

register(pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'loader.mjs'),
).href);

// Standard local-test env. The shim picks up DATABASE_URL.
process.env.DATABASE_URL ||= 'postgres://ivy_test:test@localhost:5432/ivy_test';
process.env.JWT_SECRET ||= 'test_secret_for_local_dev_only_at_least_32_chars';
process.env.PUBLIC_HOST ||= 'localhost:3001';
// Fake but non-empty, so handlers don't stop on their "email is not set
// up" branches and the real sending code runs.
process.env.RESEND_API_KEY ||= '__test__';
process.env.EMAIL_FROM ||= 'Ivy <test@example.com>';
// Nothing a test does leaves this machine. Email is answered here as sent
// (and kept, so a test can read it); any other outside host needs an answer
// from the test, or the suite fails. See tests/_lib/outbound.mjs.
installOutbound();
// Bypass the in-process hot cache (api/_lib/hotCache.js) for integration
// tests. Tests mutate the DB out-of-band between handler calls (e.g.
// promote a user to super_admin via raw SQL, then call an admin
// handler) — incompatible with a TTL cache that only invalidates on
// endpoint writes. With the cache off, every read hits the DB fresh, so
// tests see the state they just wrote. The cache's own unit test
// (tests/hot-cache.test.mjs) clears this flag to exercise the primitives.
process.env.IVY_DISABLE_HOTCACHE ||= '1';
// The sign-up form's person check (api/_lib/humanCheck.js) needs a token
// the page fetches first. Suites that call the sign-up handler directly
// run with it off; tests/fraud-protection.test.mjs turns it on.
process.env.SIGNUP_HUMAN_CHECK ||= 'off';
// The same for the "can this address receive mail" lookup (api/_lib/
// mailDomain.js): test addresses are @example.com, which cannot.
// tests/new-signups.test.mjs exercises it with a stand-in for the lookup.
process.env.SIGNUP_MAIL_CHECK ||= 'off';
// The site-wide "many failed sign-ins, tighten the limits" switch
// (api/_lib/signinPressure.js). Suites fail sign-ins on purpose and share
// one database, so it is off except in tests/signin-pressure.test.mjs.
process.env.SIGNIN_PRESSURE ||= 'off';
// No file store to list in tests, so the storage allowance never reads it
// here (api/_lib/storageAllowance.js); it uses whatever figure a test put
// in workspace_storage. A test that passes its own listing still reads.
process.env.STORAGE_MEASURE ||= 'off';
