// Can this email address receive mail at all?
//
// Before a sign-up is taken, the part after the @ is looked up: a domain
// that does not exist, or that says it takes no mail, cannot receive the
// confirmation email, so the sign-up is refused with a message that helps a
// real person who made a typo. It also keeps Ivy from sending mail that is
// certain to bounce, which is what gets a sender marked as spam.
//
// The rule is "refuse only when certain":
//   yes      the domain lists a mail server (or, with none listed, has an
//            address of its own, which mail falls back to)
//   no       the domain does not exist, or publishes "no mail here"
//   unknown  the lookup failed or timed out. The sign-up goes ahead.
// A "no" is double-checked: if a domain everybody knows cannot be found
// either, the lookup itself is broken and the answer becomes "unknown".
//
// Only the domain is looked up, never the address. Nothing is sent to it.
// SIGNUP_MAIL_CHECK=off switches the check off (the test bootstrap does).
import { Resolver } from 'node:dns/promises';
import { domainToASCII } from 'node:url';

export const UNDELIVERABLE_EMAIL_MESSAGE = 'We could not find a mail server for that email address. Please check the spelling after the @ and try again.';

// The big providers: no lookup needed.
const KNOWN = new Set(`
gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com ymail.com rocketmail.com
icloud.com me.com mac.com aol.com proton.me protonmail.com pm.me gmx.com zoho.com fastmail.com hey.com
comcast.net att.net verizon.net sbcglobal.net bellsouth.net cox.net charter.net
`.split(/\s+/).filter(Boolean));

// Names set aside for examples and testing: they never receive mail.
const RESERVED = /(^|\.)(example\.(com|net|org)|test|example|invalid|localhost)$/;

const CONTROL_DOMAIN = 'gmail.com';
const LOOKUP_TIMEOUT_MS = 3000;
const YES_TTL_MS = 10 * 60 * 1000;
const NO_TTL_MS = 2 * 60 * 1000;
const CONTROL_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 500;

const cache = new Map(); // domain -> { verdict, until }
let control = { ok: null, until: 0 };

export function mailDomainOf(email) {
  const s = String(email || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at < 1 || at === s.length - 1) return '';
  // Names with accents or other scripts are looked up in their plain form.
  return domainToASCII(s.slice(at + 1)) || '';
}

const GONE = new Set(['ENOTFOUND', 'ENODATA']);

// 'yes' | 'no' | 'unknown' for one domain, straight from the name servers.
export async function lookupMailDomain(domain, resolver) {
  try {
    const mx = (await resolver.resolveMx(domain)) || [];
    if (mx.some((r) => r && r.exchange && r.exchange !== '.')) return 'yes';
    // A single empty entry is a domain saying "no mail here".
    if (mx.length) return 'no';
  } catch (e) {
    if (e?.code === 'ENOTFOUND') return 'no';
    if (e?.code !== 'ENODATA') return 'unknown';
  }
  // No mail server listed: mail goes to the domain's own address, if any.
  let unsure = false;
  for (const fn of ['resolve4', 'resolve6']) {
    try {
      if (((await resolver[fn](domain)) || []).length) return 'yes';
    } catch (e) {
      if (!GONE.has(e?.code)) unsure = true;
    }
  }
  return unsure ? 'unknown' : 'no';
}

const within = (promise, ms) => Promise.race([
  promise,
  new Promise((resolve) => { const t = setTimeout(() => resolve('unknown'), ms); t.unref?.(); }),
]);

async function lookupIsWorking(resolver, now) {
  if (control.ok !== null && control.until > now) return control.ok;
  const verdict = await within(lookupMailDomain(CONTROL_DOMAIN, resolver).catch(() => 'unknown'), LOOKUP_TIMEOUT_MS);
  control = { ok: verdict === 'yes', until: now + CONTROL_TTL_MS };
  return control.ok;
}

// { verdict: 'yes' | 'no' | 'unknown' | 'skipped', domain }
export async function checkMailDomain(email, { resolver, now = Date.now(), force = false } = {}) {
  const domain = mailDomainOf(email);
  if (!force && process.env.SIGNUP_MAIL_CHECK === 'off') return { verdict: 'skipped', domain };
  if (!domain) return { verdict: 'no', domain };
  if (RESERVED.test(domain)) return { verdict: 'no', domain };
  if (KNOWN.has(domain)) return { verdict: 'yes', domain };
  const hit = cache.get(domain);
  if (hit && hit.until > now) return { verdict: hit.verdict, domain };
  const r = resolver || new Resolver({ timeout: 1200, tries: 2 });
  let verdict = await within(lookupMailDomain(domain, r).catch(() => 'unknown'), LOOKUP_TIMEOUT_MS);
  if (verdict === 'no' && !(await lookupIsWorking(r, now))) verdict = 'unknown';
  if (verdict !== 'unknown') {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(domain, { verdict, until: now + (verdict === 'yes' ? YES_TTL_MS : NO_TTL_MS) });
  }
  return { verdict, domain };
}

// For tests.
export function resetMailDomainCache() {
  cache.clear();
  control = { ok: null, until: 0 };
}
