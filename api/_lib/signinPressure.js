// Tighter sign-in limits while the whole site is under a guessing attack.
//
// The ordinary limits (api/auth/login.js) are per network address and per
// address-and-email pair. Guessing spread thinly over thousands of
// addresses, a few tries from each, stays under every one of them: until
// now it only raised the operator alert for 100 failed sign-ins in an hour
// (docs/ops-alerts.md, signin_failures).
//
// Every failed sign-in on the site is now counted in one place. When there
// have been 40 in ten minutes, far more than honest typos produce, the
// limits tighten for everyone until the rate falls back:
//
//                                       normal      under attack
//   wrong tries, one email from one
//   address, before a 60-minute lock      5             3
//   wrong tries from one address,
//   any emails, before a lock            20             6
//   wrong tries on one email from
//   anywhere before each try is slowed   10 (2 s)       3 (4 s)
//   pause before a wrong try is answered  none          1.5 s
//
// That cuts what each attacking address can try by more than two thirds
// and slows every guess. A real person still gets three tries, and the
// right password always signs in: nothing here stands between a correct
// password and its account.
//
// It fails open: if the count cannot be read, the normal limits apply.
import { sql } from './db.js';
import { recordAttempt } from './rate-limit.js';

export const SITE_FAIL_KEY = 'login:fail:site';
export const PRESSURE_WINDOW_SECONDS = 10 * 60;
export const PRESSURE_FAILURES = 40;
export const NORMAL_LIMITS = Object.freeze({ underPressure: false, pairMax: 5, ipMax: 20, emailSoft: 10, softDelayMs: 2000, missDelayMs: 0 });
export const PRESSURE_LIMITS = Object.freeze({ underPressure: true, pairMax: 3, ipMax: 6, emailSoft: 3, softDelayMs: 4000, missDelayMs: 1500 });

// The limits that apply to a sign-in attempt arriving now.
export async function signinLimits() {
  // The test suites share one database and make failed sign-ins on purpose;
  // tests/bootstrap.mjs turns this off so one suite cannot tighten the
  // limits another is measuring. tests/signin-pressure.test.mjs turns it on.
  if (process.env.SIGNIN_PRESSURE === 'off') return NORMAL_LIMITS;
  try {
    // Stops counting at the threshold: under attack the window can hold
    // thousands of rows and only "40 or more" matters.
    const { rows } = await sql`
      SELECT COUNT(*)::int AS n FROM (
        SELECT 1 FROM rate_limits
         WHERE key = ${SITE_FAIL_KEY}
           AND attempted_at > NOW() - make_interval(secs => ${PRESSURE_WINDOW_SECONDS})
         LIMIT ${PRESSURE_FAILURES}
      ) recent`;
    return rows[0].n >= PRESSURE_FAILURES ? PRESSURE_LIMITS : NORMAL_LIMITS;
  } catch {
    return NORMAL_LIMITS;
  }
}

// One more failed sign-in somewhere on the site.
export async function noteFailedSignin() {
  try { await recordAttempt(SITE_FAIL_KEY); } catch { /* never blocks an answer */ }
}
