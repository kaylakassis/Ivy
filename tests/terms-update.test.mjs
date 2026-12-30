// Legal documents: the owner's Terms of Service (45 sections) and Privacy
// Policy (26 sections, one table), both from her PDFs dated November 28,
// 2026, and the Accessibility Statement and Do Not Sell page of November
// 24, 2026, all put in word for word as she supplied them.
//   [1] each page says exactly what was supplied (tests/fixtures/legal)
//   [2] the version is the same everywhere, and the notice period is honoured
//   [3] an older iPhone app can still sign people up, and is never walled
//   [4] a copy of the app that carries the new Terms asks once, and records it
//   [5] review names on public pages are first name + last initial
//
// Run: node --import ./tests/bootstrap.mjs ./tests/terms-update.test.mjs
import { readFileSync, existsSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession, invalidateUserCache } from '../api/_lib/auth.js';
import { CURRENT_TERMS_VERSION, PRIOR_TERMS_VERSIONS, acceptableTermsVersion, CURRENT_PRIVACY_VERSION, PRIOR_PRIVACY_VERSIONS, acceptablePrivacyVersion, LEGAL_EFFECTIVE_AT, LEGAL_EFFECTIVE_LABEL, inLegalNoticePeriod } from '../api/_lib/legal.js';
import { CURRENT_TERMS_VERSION as WEB_TERMS, CURRENT_PRIVACY_VERSION as WEB_PRIVACY } from '../src/lib/legal.js';
import { issueFormToken } from '../api/_lib/humanCheck.js';
import { serializeReview, publicReviewerName } from '../api/_lib/reviews.js';
import signupHandler from '../api/auth/signup.js';
import meHandler from '../api/auth/me.js';
import acceptHandler from '../api/me/accept-terms.js';
import { finishSignup } from './_lib/signup.mjs';

let pass = 0, fail = 0;
const assert = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const HOST = 'localhost:3000';
const users = [];
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
function mkRes() {
  return { statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } };
}
let ipN = 20;
async function call(handler, { method = 'GET', userId, query = {}, body, headers = {} } = {}) {
  const req = { method, url: '/api/x', query, body, headers: { host: HOST, origin: `http://${HOST}`, 'x-real-ip': `198.51.100.${ipN}`, 'content-type': 'application/json', ...(userId ? { cookie: `ivy_session=${signSession(userId)}` } : {}), ...headers } };
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}

async function main() {
  await ensureSchemaApplied();

  console.log('\n[1] the documents');
  // What a reader sees: the page with its markup taken away.
  const shown = (file, from, to) => {
    const code = read(file);
    const body = code.slice(code.indexOf(from) + from.length, code.lastIndexOf(to));
    return body.replace(/<\/?(?:a|LegalLink|strong)\b[^>]*>/g, '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(Boolean);
  };
  const supplied = (name) => read(`tests/fixtures/legal/${name}`).replace(/^\* /gm, '').split(/\s+/).filter(Boolean);
  const firstDiff = (a, b) => { const i = a.findIndex((w, n) => w !== b[n]); return i < 0 ? (a.length === b.length ? '' : `length ${a.length} vs ${b.length}`) : `word ${i}: "${a.slice(Math.max(0, i - 3), i + 3).join(' ')}" vs "${b.slice(Math.max(0, i - 3), i + 3).join(' ')}"`; };
  const docs = [
    ['Terms of Service', 'src/features/legal/TermsPage.jsx', 'path="/terms"', '</LegalPage>', 'terms-2026-11-28.txt'],
    ['Privacy Policy', 'src/features/legal/PrivacyPage.jsx', '    <>', '    </>', 'privacy-2026-11-28.txt'],
    ['Accessibility Statement', 'src/features/legal/AccessibilityPage.jsx', 'path="/accessibility"', '</LegalPage>', 'accessibility-2026-11-24.txt'],
    ['Do Not Sell page', 'src/features/legal/DoNotSellPage.jsx', 'path="/do-not-sell"', '</LegalPage>', 'do-not-sell-2026-11-24.txt'],
  ];
  for (const [name, file, from, to, fx] of docs) {
    // The opening tag's own description="..." line comes before the text.
    const words = shown(file, from, to); const want = supplied(fx);
    const start = words.indexOf(want[0]);
    const diff = firstDiff(words.slice(start), want);
    assert(start >= 0 && diff === '', `${name}: word for word what was supplied (${want.length} words)${diff ? ' - ' + diff : ''}`);
    const code = read(file).replace(/^\s*\/\/.*$/gm, '');
    const emails = [...new Set(code.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || [])];
    assert(emails.length === 1 && emails[0] === 'support@joinivy.ai', `${name}: every email address is support@joinivy.ai (${emails.join(', ')})`);
    assert(!/[–—]/.test(code) && !/Anthropic|Claude|OpenAI|GPT/.test(code), `${name}: no dashes, and the AI provider is not named`);
  }
  // The owner's decision: her Privacy Policy PDF names the AI provider in
  // two places; those carry the wording of her previous policy instead.
  const privacyText = read('src/features/legal/PrivacyPage.jsx');
  assert(/<P>Ivy incorporates artificial intelligence features powered by third-party large language model providers\.<\/P>/.test(privacyText) && /<li>Artificial intelligence providers: Processing AI prompts, contextual information, and responses\. Information concerning our current AI provider is available upon request\.<\/li>/.test(privacyText),
    'Privacy Policy 5.1 and 7.1: the provider is described, not named, in the words of the previous policy');
  const page = read('src/features/legal/TermsPage.jsx');
  const heads = [...page.matchAll(/<H2>(\d+)\. ([^<]+)<\/H2>/g)].map((m) => [Number(m[1]), m[2]]);
  assert(heads.length === 45 && heads.every(([n], i) => n === i + 1), `the Terms have 45 sections, numbered in order (${heads.length})`);
  const title = (n) => heads[n - 1]?.[1];
  assert(title(4) === 'Artificial Intelligence Features' && title(9) === 'Gift Cards, Memberships, Packages, and Saved Payment Methods' && title(12) === 'Electronic Signatures' && title(21) === 'Ivy Web Addresses'
    && title(25) === 'Subscription Fees, Billing, and Automatic Renewal' && title(34) === 'Dispute Resolution and Arbitration' && title(35) === 'Client Terms' && title(36) === 'Apple App Store Terms' && title(38) === 'Changes to These Terms' && title(45) === 'Contact Information',
    'with each section where the supplied PDF has it, including the long headings that wrap onto two lines there');
  const subs = [...page.matchAll(/<H3>(\d+)\.(\d+) /g)].map((m) => `${m[1]}.${m[2]}`);
  assert(subs.length === 102 && new Set(subs).size === 102 && /<H3>34\.8 Right to opt out<\/H3>/.test(page) && /<H3>34\.10 Changes to arbitration provisions<\/H3>/.test(page) && /<H3>35\.20 Changes and contact<\/H3>/.test(page) && /subject line should be "Arbitration Opt-Out\."/.test(page),
    'all 102 sub-sections are headed, including the arbitration opt-out and the client terms');
  assert((page.match(/<li>/g) || []).length === 244 && (page.match(/<UL>/g) || []).length === 34, 'the 34 bullet lists hold the same 244 points as the PDF');
  assert((page.match(/<P><strong>(?:\([ab]\) )?[^a-z<]{20,}<\/strong><\/P>/g) || []).length === 15, 'the fifteen capital-letter paragraphs stand out in bold');
  assert(/advisor-client, healthcare provider-patient/.test(page) && /non-transferable, non-sublicensable/.test(page) && /in-app notification/.test(page) && !/advisorclient|nontransferable|\binapp\b|AIgenerated/.test(page),
    'words the PDF breaks at a hyphen across two lines are whole again, with their hyphen');
  assert(!/\[insert|\binsert date\b/.test(page) && /joinivy\.ai\/\[your-business-name\]/.test(page), 'the PDF\'s "insert date" note is not printed (the page shows the real date); its example web address is');
  const policy = read('src/features/legal/PrivacyPage.jsx');
  const pHeads = [...policy.matchAll(/<H2>(\d+)\. ([^<]+)<\/H2>/g)].map((m) => Number(m[1]));
  assert(pHeads.length === 26 && pHeads.every((n, i) => n === i + 1) && (policy.match(/<H3>\d+\.\d+ /g) || []).length === 74 && (policy.match(/<li>/g) || []).length === 262 && /export function PrivacyPolicyBody\(\)/.test(policy),
    'the Privacy Policy has 26 sections, 74 sub-sections and the same 262 bullet points as the PDF, and the in-app notice can still show it');
  const tbl = policy.slice(policy.indexOf('<Table>'), policy.indexOf('</Table>'));
  assert((policy.match(/<Table>/g) || []).length === 1 && /<thead><tr><th>Category<\/th><th>Examples<\/th><th>Purposes<\/th><th>Categories of recipients<\/th><\/tr><\/thead>/.test(tbl) && (tbl.match(/<tr><td>/g) || []).length === 10 && (tbl.match(/<td>/g) || []).length === 40
    && /<tr><td>Identifiers<\/td><td>Names, email addresses, phone numbers, account identifiers, IP addresses<\/td>/.test(tbl) && /<tr><td>Sensitive personal information<\/td>/.test(tbl) && policy.indexOf('<Table>') > policy.indexOf('18.1 Categories of personal information') && policy.indexOf('</Table>') < policy.indexOf('18.2 Sources and purposes'),
    'the table in section 18.1 is a real table: one heading row (not repeated per page), ten rows of four cells, in the PDF\'s order');
  assert(/min-width: 620px/.test(read('src/features/legal/LegalPage.jsx')) && /overflowX: 'auto'/.test(read('src/features/legal/LegalPage.jsx')), 'on a phone the table scrolls sideways inside its own box instead of widening the page');
  assert(/TERMS_LAST_UPDATED = 'November 28, 2026'/.test(page) && new RegExp(`TERMS_EFFECTIVE = '${LEGAL_EFFECTIVE_LABEL}'`).test(page) && /Effective date: \{effectiveDate\}/.test(read('src/features/legal/LegalPage.jsx')),
    `the Terms show "Last updated: November 28, 2026" and the effective date the app enforces (${LEGAL_EFFECTIVE_LABEL})`);
  assert(/PRIVACY_LAST_UPDATED = 'November 28, 2026'/.test(policy) && new RegExp(`PRIVACY_EFFECTIVE = '${LEGAL_EFFECTIVE_LABEL}'`).test(policy), `the Privacy Policy shows the same dates, as printed in its PDF (November 28 and ${LEGAL_EFFECTIVE_LABEL})`);

  console.log('\n[2] one version everywhere, and the notice period');
  const pageVersion = /TERMS_VERSION = '([^']+)'/.exec(page)[1];
  const policyVersion = /PRIVACY_VERSION = '([^']+)'/.exec(policy)[1];
  assert(CURRENT_TERMS_VERSION === '2026-11-28' && WEB_TERMS === CURRENT_TERMS_VERSION && pageVersion === CURRENT_TERMS_VERSION, `Terms: server, app and page agree (${CURRENT_TERMS_VERSION})`);
  assert(CURRENT_PRIVACY_VERSION === '2026-11-28' && WEB_PRIVACY === CURRENT_PRIVACY_VERSION && policyVersion === CURRENT_PRIVACY_VERSION, `Privacy Policy: server, app and page agree (${CURRENT_PRIVACY_VERSION})`);
  assert(PRIOR_TERMS_VERSIONS[0] === '2026-11-24' && PRIOR_TERMS_VERSIONS.includes('2026-11-19') && PRIOR_TERMS_VERSIONS.includes('2026-05-05') && acceptableTermsVersion('2026-11-24') === '2026-11-24' && acceptableTermsVersion('2026-11-19') === '2026-11-19' && acceptableTermsVersion('2026-05-05') === '2026-05-05' && acceptableTermsVersion(CURRENT_TERMS_VERSION) === CURRENT_TERMS_VERSION && acceptableTermsVersion('1999-01-01') === null && acceptableTermsVersion('') === null,
    'the earlier Terms versions are the only others accepted at sign-up (iPhone apps that still carry them)');
  assert(PRIOR_PRIVACY_VERSIONS[0] === '2026-11-24' && PRIOR_PRIVACY_VERSIONS.includes('2026-11-19') && acceptablePrivacyVersion('2026-11-24') === '2026-11-24' && acceptablePrivacyVersion('2026-11-19') === '2026-11-19' && acceptablePrivacyVersion('2020-01-01') === null, 'and the same for the Privacy Policy');
  const effective = new Date(LEGAL_EFFECTIVE_AT);
  const label = effective.toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'long', day: 'numeric', year: 'numeric' });
  const hour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(effective);
  assert(label === LEGAL_EFFECTIVE_LABEL && hour === '00:00',
    `the moment the app starts requiring acceptance is midnight in California on the date it prints (${LEGAL_EFFECTIVE_LABEL})`);
  const published = Date.parse('2026-11-29T00:00:00-08:00');
  assert((effective.getTime() - published) / 864e5 >= 14 && inLegalNoticePeriod(effective.getTime() - 60000) && !inLegalNoticePeriod(effective.getTime()),
    'that is at least 14 days after the Terms were published on November 29, 2026, as the Terms promise');

  console.log('\n[3] an older iPhone app');
  // Like every sign-up, the older app's is answered "check your email" (in
  // the words of a refused request, 409, which that app shows). The account
  // is made at once, recorded with the version the app showed, and is
  // finished when the emailed link is opened.
  const taken = (r) => r.statusCode === 409 && r.body?.code === 'confirm_email' && r.body?.checkEmail === true;
  const openLink = (email) => finishSignup({ email, password: 'a-good-password-123', headers: { host: HOST } });
  const signup = (email, terms, extra = {}) => { ipN++; return call(signupHandler, { method: 'POST', headers: { 'x-client-platform': 'ios', origin: 'capacitor://localhost' }, body: {
    email, password: 'a-good-password-123', name: 'Terms Tester', acceptedTermsVersion: terms, acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
    accountEmailsConsent: true, formToken: issueFormToken(Date.now() - 5000), ...extra } }); };
  const oldEmail = `terms-old-${S}@example.com`;
  let r = await signup(oldEmail, '2026-05-05');
  let oldUser = (await sql`SELECT id, terms_version FROM users WHERE email = ${oldEmail}`).rows[0];
  if (oldUser) users.push(oldUser.id);
  assert(taken(r) && oldUser?.terms_version === '2026-05-05', `it can still create an account, recorded as the version it showed (${r.statusCode} ${JSON.stringify(r.body?.error || '')})`);
  let opened = await openLink(oldEmail);
  oldUser = (await sql`SELECT id, terms_version, email_verified_at FROM users WHERE email = ${oldEmail}`).rows[0];
  assert(opened.body?.confirmed === true && !!oldUser?.email_verified_at && oldUser.terms_version === '2026-05-05', `opening the emailed link finishes that account, still on the version it showed (${opened.statusCode})`);
  const acc = oldUser ? (await sql`SELECT version FROM legal_acceptances WHERE user_id = ${oldUser.id} AND document = 'terms'`).rows[0] : null;
  assert(acc?.version === '2026-05-05', 'and the acceptance record says the same');
  r = await signup(`terms-bad-${S}@example.com`, '2020-01-01');
  assert(r.statusCode === 400 && /current Terms/.test(r.body.error), 'a made-up version is refused');
  r = await call(meHandler, { userId: oldUser.id, headers: { 'x-client-platform': 'ios', origin: 'capacitor://localhost' } });
  assert(r.statusCode === 200 && r.body.terms.needsAcceptance === false && r.body.terms.currentVersion === CURRENT_TERMS_VERSION, 'the old app is not walled: it cannot show the new Terms, so it is not asked');
  r = await call(meHandler, { userId: oldUser.id, query: { tv: '2026-05-05' } });
  assert(r.body.terms.needsAcceptance === false, 'same for any copy that says it carries the old version');
  r = await call(meHandler, { userId: oldUser.id });
  assert(r.body.terms.needsAcceptance === false, 'and for a browser tab left open from before the update');
  r = await call(acceptHandler, { method: 'POST', userId: oldUser.id, body: { version: '2026-05-05' } });
  assert(r.statusCode === 400, 'acceptance of the old text is never recorded as acceptance of the new');
  const midEmail = `terms-mid-${S}@example.com`;
  r = await signup(midEmail, '2026-11-19', { acceptedPrivacyVersion: '2026-11-19' });
  opened = await openLink(midEmail);
  const midUser = (await sql`SELECT id, terms_version, privacy_version, email_verified_at FROM users WHERE email = ${midEmail}`).rows[0];
  if (midUser) users.push(midUser.id);
  assert(taken(r) && opened.body?.confirmed === true && !!midUser?.email_verified_at && midUser?.terms_version === '2026-11-19' && midUser?.privacy_version === '2026-11-19', 'an iPhone app carrying last week\'s documents can still sign people up, recorded as what it showed');
  r = await call(meHandler, { userId: midUser.id, query: { tv: '2026-11-19', pv: '2026-11-19' }, headers: { 'x-client-platform': 'ios', origin: 'capacitor://localhost' } });
  assert(r.body.terms.needsAcceptance === false && r.body.privacy.needsAcknowledgement === false, 'and that app is asked nothing it cannot show');

  console.log('\n[4] a copy that carries the new Terms');
  r = await call(meHandler, { userId: oldUser.id, query: { tv: CURRENT_TERMS_VERSION, pv: CURRENT_PRIVACY_VERSION } });
  assert(r.body.terms.needsAcceptance === true && r.body.terms.acceptedVersion === '2026-05-05', 'asks this person to accept');
  assert(r.body.terms.canDefer === inLegalNoticePeriod() && r.body.terms.effectiveLabel === LEGAL_EFFECTIVE_LABEL && r.body.terms.effectiveAt === LEGAL_EFFECTIVE_AT,
    `during the 14 days' notice they may put it off; from the effective date they may not (now: ${r.body.terms.canDefer ? 'may put it off' : 'must answer'})`);
  await sql`UPDATE users SET terms_version = NULL WHERE id = ${midUser.id}`; invalidateUserCache(midUser.id);
  r = await call(meHandler, { userId: midUser.id, query: { tv: CURRENT_TERMS_VERSION, pv: CURRENT_PRIVACY_VERSION } });
  assert(r.body.terms.needsAcceptance === true && r.body.terms.canDefer === false, 'someone with no acceptance on record at all cannot put it off');
  await sql`UPDATE users SET terms_version = '2026-11-19' WHERE id = ${midUser.id}`; invalidateUserCache(midUser.id);
  r = await call(meHandler, { userId: midUser.id, query: { tv: CURRENT_TERMS_VERSION, pv: CURRENT_PRIVACY_VERSION } });
  assert(r.body.terms.needsAcceptance === true && r.body.privacy.needsAcknowledgement === true, 'someone on last week\'s versions is asked about both documents');
  r = await call(acceptHandler, { method: 'POST', userId: midUser.id, body: { version: CURRENT_TERMS_VERSION } });
  const r2 = await call(acceptHandler, { method: 'POST', userId: midUser.id, body: { document: 'privacy', version: CURRENT_PRIVACY_VERSION } });
  invalidateUserCache(midUser.id);
  const both = (await sql`SELECT document, version FROM legal_acceptances WHERE user_id = ${midUser.id}`).rows.map((x) => `${x.document}:${x.version}`);
  assert(r.statusCode === 200 && r2.statusCode === 200 && both.includes(`terms:${CURRENT_TERMS_VERSION}`) && both.includes(`privacy:${CURRENT_PRIVACY_VERSION}`) && both.includes('terms:2026-11-19'),
    'accepting records each document, with the earlier acceptance kept');
  r = await call(meHandler, { userId: midUser.id, query: { tv: CURRENT_TERMS_VERSION, pv: CURRENT_PRIVACY_VERSION } });
  assert(r.body.terms.needsAcceptance === false && r.body.privacy.needsAcknowledgement === false, 'and neither is asked again');
  r = await call(acceptHandler, { method: 'POST', userId: oldUser.id, body: { version: CURRENT_TERMS_VERSION } });
  invalidateUserCache(oldUser.id);
  const now = (await sql`SELECT terms_version FROM users WHERE id = ${oldUser.id}`).rows[0];
  const rows = (await sql`SELECT version FROM legal_acceptances WHERE user_id = ${oldUser.id} AND document = 'terms' ORDER BY accepted_at`.catch(() => sql`SELECT version FROM legal_acceptances WHERE user_id = ${oldUser.id} AND document = 'terms'`)).rows.map((x) => x.version);
  assert(r.statusCode === 200 && now.terms_version === CURRENT_TERMS_VERSION && rows.includes('2026-05-05') && rows.includes(CURRENT_TERMS_VERSION), 'accepting records the new version and keeps the earlier record');
  r = await call(meHandler, { userId: oldUser.id, query: { tv: CURRENT_TERMS_VERSION } });
  assert(r.body.terms.needsAcceptance === false, 'and they are not asked again');
  const newEmail = `terms-new-${S}@example.com`;
  r = await signup(newEmail, CURRENT_TERMS_VERSION, { confirmFirst: true });   // the current app sends the flag
  const newUser = (await sql`SELECT id, terms_version FROM users WHERE email = ${newEmail}`).rows[0];
  if (newUser) users.push(newUser.id);
  assert(r.statusCode === 202 && newUser?.terms_version === CURRENT_TERMS_VERSION, `a new sign-up on the current app accepts the current Terms (${r.statusCode})`);
  const auth = read('src/lib/auth.jsx'); const modal = read('src/components/TermsAcceptModal.jsx');
  assert(/&tv=\$\{encodeURIComponent\(CURRENT_TERMS_VERSION\)\}/.test(auth), 'the app tells the server which Terms it carries');
  const intro = modal.slice(modal.indexOf('const docs ='), modal.indexOf('return ('));
  assert(/We updated our \$\{docs\}\. Please read them, then accept to continue\./.test(intro) && /We updated our \$\{docs\}\. \$\{privacyAlsoUpdated \? 'They take' : 'The updated Terms take'\} effect on \$\{terms\.effectiveLabel\}\. Please read them, then accept\./.test(intro)
    && !/arbitration|section \d|class|liabil|what changed|we changed/i.test(intro) && /Read Terms/.test(modal) && /Read Privacy Policy/.test(modal) && /Sign out/.test(modal),
    'the prompt only says the documents were updated (and when they take effect), with links to read them and a choice to accept or sign out');
  assert(/\{canDefer && \(\s*<button onClick=\{remindLater\}[^>]*data-terms-later>\s*Remind me later/.test(modal) && /if \(canDefer && later === terms\.currentVersion\) return null;/.test(modal) && /sessionStorage\.setItem\(LATER_KEY, terms\.currentVersion\)/.test(modal),
    '"Remind me later" exists only while the server says the notice period is running, and only lasts until Ivy is next opened');
  assert(/if \(privacy\?\.needsAcknowledgement\) \{\s*privacyDone = await api\.post\('\/me\/accept-terms', \{ document: 'privacy', version: CURRENT_PRIVACY_VERSION \}/.test(auth) && /privacyAlsoUpdated/.test(modal),
    'one answer covers both documents when both were updated, so nobody is asked twice in a row');
  const helper = read('api/helper/accept.js');
  assert(/acceptableTermsVersion\(body\.acceptedTermsVersion\)/.test(helper), 'a helper accepting an invite from an older app is handled the same way');
  const account = read('src/features/account/AccountPage.jsx');
  assert(/every week/.test(account) && !/monthly or annual/.test(account) && /until you cancel/.test(account) && /Account, then Plan, then Manage subscription/.test(account),
    'the checkout confirmation describes renewal the way the Terms do: its period, until cancelled, and where to cancel');

  console.log('\n[4a] a business confirms it is not covered by HIPAA (Terms 6.8; the Privacy Policy says each business is asked)');
  const hipaaRows = async (id) => (await sql`SELECT version, ip FROM legal_acceptances WHERE user_id = ${id} AND document = 'hipaa_confirmation'`).rows;
  const hEmail = `terms-hipaa-${S}@example.com`;
  r = await signup(hEmail, CURRENT_TERMS_VERSION, { hipaaConfirmation: true });
  const hUser = (await sql`SELECT id FROM users WHERE email = ${hEmail}`).rows[0];
  if (hUser) users.push(hUser.id);
  let hr = hUser ? await hipaaRows(hUser.id) : [];
  assert(hr.length === 1 && hr[0].version === '2026-11-28' && !!hr[0].ip, 'a business that ticks the box at sign-up has the confirmation on record, with the wording\'s version and where it came from');
  assert((await hipaaRows(newUser.id)).length === 0 && (await hipaaRows(midUser.id)).length === 0, 'a sign-up from an app that does not show the box records nothing (nobody is recorded as confirming something they were not shown)');
  const cEmail = `terms-hclient-${S}@example.com`;
  r = await signup(cEmail, CURRENT_TERMS_VERSION, { mode: 'client', hipaaConfirmation: true });
  const cUser = (await sql`SELECT id FROM users WHERE email = ${cEmail}`).rows[0];
  if (cUser) users.push(cUser.id);
  assert(!!cUser && (await hipaaRows(cUser.id)).length === 0, 'a client signing up is not a business and is never recorded as confirming it');
  await sql`UPDATE users SET terms_version = '2026-11-24' WHERE id = ${newUser.id}`; invalidateUserCache(newUser.id);
  r = await call(acceptHandler, { method: 'POST', userId: newUser.id, body: { version: CURRENT_TERMS_VERSION, hipaaConfirmation: true } });
  assert(r.statusCode === 200 && (await hipaaRows(newUser.id)).length === 1, 'an existing owner who accepts the updated Terms confirms it then, and that is recorded too');
  const authPage = read('src/features/auth/AuthPage.jsx'); const webLegal = read('src/lib/legal.js');
  assert(/HIPAA_CONFIRMATION_TEXT = 'I confirm that my business is not subject to HIPAA in connection with its use of Ivy, and that I will not store protected health information \(PHI\) in Ivy\.'/.test(webLegal), 'the sentence follows the words of Terms 6.8');
  assert(/\{role === 'owner' && \(\s*<ConsentBox checked=\{notHipaa\} onChange=\{setNotHipaa\} testId="consent-hipaa">\s*\{HIPAA_CONFIRMATION_TEXT\}/.test(authPage) && /acceptedEmails && \(role !== 'owner' \|\| notHipaa\)/.test(authPage) && /notHipaa: role === 'owner' && notHipaa/.test(authPage),
    'the sign-up form shows the box to businesses only, and a business cannot continue without it');
  assert(/<TermsAcceptModal owner=\{!!ctx\?\.isOwner\}\/>/.test(read('src/components/layout/AppShell.jsx')) && /\{owner && <span data-hipaa-confirm>\{' '\}\{HIPAA_CONFIRMATION_TEXT\}<\/span>\}/.test(modal) && /acceptCurrentTerms\(\{ hipaaConfirmation: owner \}\)/.test(modal)
    && /<TermsAcceptModal\/>/.test(read('src/features/client/ClientShell.jsx')) && /<TermsAcceptModal\/>/.test(read('src/features/helper/HelperShell.jsx')),
    'the accept prompt adds the sentence for owners only; clients and helpers never see it');

  console.log('\n[4b] clients are shown the Terms where they act (section 35.2)');
  const noteSrc = read('src/components/PrivacyNote.jsx');
  assert(/TERMS_URL = 'https:\/\/www\.joinivy\.ai\/terms'/.test(noteSrc) && /By continuing, you agree to Ivy&apos;s\{' '\}\s*<a href=\{TERMS_URL\} target="_blank" rel="noopener noreferrer"[^>]*>Terms of Service<\/a>\./.test(noteSrc),
    'the line reads "By continuing, you agree to Ivy\'s Terms of Service", linked with a full address (it also runs on customer domains and in embeds)');
  assert(/<Agree\/>\{' '\}Your details are shared with \{who\}/.test(noteSrc) && /export function TermsNote/.test(noteSrc) && /<Agree\/>\{' '\}See the <PrivacyLink\/>\./.test(noteSrc),
    'forms that collect details carry it ahead of the privacy sentence; pages where nothing is typed carry the short form');
  for (const [file, what] of [['src/features/finance/PublicInvoice.jsx', 'paying an invoice'], ['src/features/finance/PublicQuote.jsx', 'accepting a quote'], ['src/features/documents/SignPage.jsx', 'signing a document'], ['src/features/reviews/ReviewPage.jsx', 'leaving a review']]) {
    const code = read(file);
    assert(/import \{ TermsNote \} from '..\/..\/components\/PrivacyNote\.jsx';/.test(code) && (code.match(/<TermsNote /g) || []).length === 1, `${what}: the line is on the page, once`);
  }
  assert(/!paidFlag && !bankProcessing && !showClaimThanks && <TermsNote/.test(read('src/features/finance/PublicInvoice.jsx')), 'on an invoice it shows only while there is still something to pay');
  const sign = read('src/features/documents/SignPage.jsx');
  assert(sign.indexOf('<TermsNote ') > sign.indexOf('data-consent') && sign.indexOf('<TermsNote ') < sign.indexOf('data-finish'), 'on the signing page it sits between the consent box and the Sign button');
  const names = ['src/features/billing/Paywall.jsx', 'src/features/marketing/site/SiteSupport.jsx', 'src/features/marketing/site/Chrome.jsx', 'src/features/auth/AuthShell.jsx', 'src/features/auth/WelcomePage.jsx', 'src/features/auth/WaitlistPage.jsx',
    'src/features/marketing/MarketingShell.jsx', 'src/features/legal/LegalPage.jsx', 'src/features/helper/AcceptHelperInvite.jsx', 'api/_lib/welcome-content.js', 'public/blog.html', 'public/blog/gift-cards-small-business.html'].map(read).join('\n');
  assert(!/Terms of Use|terms and conditions|Terms &amp; Conditions|T&amp;Cs?\b/i.test(names) && !/\/terms"[^>]*>Terms<\//.test(names) && (names.match(/Terms of Service<\//g) || []).length >= 12,
    'the document is called "Terms of Service" wherever it is linked: no "Terms of Use", "terms and conditions" or bare "Terms" link');

  console.log('\n[5] reviewers on public pages');
  assert(publicReviewerName('Jane Doe') === 'Jane D.' && publicReviewerName('Mary Ann O\'Neil') === 'Mary O.' && publicReviewerName('José García-López') === 'José G.', 'first name and last initial');
  assert(publicReviewerName('Cher') === 'Cher' && publicReviewerName('jane.doe') === 'jane' && publicReviewerName('') === 'Anonymous' && publicReviewerName('Verified client') === 'Verified client', 'one-word names, email-style names and placeholders are handled');
  const row = { id: 'r', rating: 5, text: 'Great', reviewer_name: 'Jane Doe', status: 'visible', created_at: new Date() };
  assert(serializeReview(row).reviewerName === 'Jane D.' && serializeReview(row, { includeHidden: true }).reviewerName === 'Jane Doe', 'the public gets "Jane D."; the owner still sees "Jane Doe"');
  assert(/reviewerName: publicReviewerName\(r\.reviewer_name\)/.test(read('api/calendar/public/[slug].js')) && /reviewerName: publicReviewerName\(r\.reviewer_name\)/.test(read('api/_lib/shops.js')), 'the booking page and shop pages use the same rule');

  console.log('\n[6] old files');
  assert(!existsSync(new URL('../chats', import.meta.url)) && !existsSync(new URL('../project', import.meta.url)) && !/project\/|chats\//.test(read('README.md')), 'the old chat transcript and prototype are out of the code');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of users) {
    await sql`DELETE FROM workspaces WHERE owner_id = ${id}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
