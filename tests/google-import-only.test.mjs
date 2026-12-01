// Connecting Google Calendar for the appointment import must never, by
// itself, start copying a business's bookings into Google.
//
//   [1] while calendar sync is switched off, every connection is import-only
//   [2] an import-only connection reads and never writes
//   [3] it ends by itself after a day, and can be ended at any time
//   [4] a business that already has a sync is told, and can stop it
//   [5] the screens and the marketing wording
//
// Run: node --import ./tests/bootstrap.mjs ./tests/google-import-only.test.mjs
import { readFileSync } from 'node:fs';
process.env.APP_URL = 'https://www.joinivy.ai';
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.GOOGLE_OAUTH_CLIENT_ID = 'import-only-client';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'import-only-secret';

const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { encrypt, decrypt } = await import('../api/_lib/secrets.js');
const { CALENDAR_SYNC_ENABLED, IMPORT_CONNECTION_HOURS } = await import('../api/_lib/calendarSync.js');
const appSwitch = await import('../src/lib/calendarSync.js');
const { describeConnection, expireImportConnections } = await import('../api/_lib/googleConnection.js');
const { syncOnBookingCreated, syncOnBookingUpdated, loadGoogleImportAccess } = await import('../api/_lib/googleSync.js');
const connect = (await import('../api/calendar/google/connect.js')).default;
const callback = (await import('../api/calendar/google/callback.js')).default;
const status = (await import('../api/calendar/google/status.js')).default;
const disconnect = (await import('../api/calendar/google/disconnect.js')).default;
const googleEvents = (await import('../api/import/google-events.js')).default;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

// ── A stand-in for Google that records every call made to it ──
const calls = [];
let tokenN = 0;
const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); const method = init.method || 'GET';
  calls.push({ url: u, method, body: typeof init.body === 'string' ? init.body : String(init.body || '') });
  if (u.startsWith('https://oauth2.googleapis.com/token')) {
    return /grant_type=authorization_code/.test(String(init.body || '')) ? json({ access_token: 'at-new', refresh_token: `refresh-${++tokenN}`, expires_in: 3600 }) : json({ access_token: 'at-test', expires_in: 3600 });
  }
  if (u.startsWith('https://oauth2.googleapis.com/revoke')) return json({});
  if (u.startsWith('https://openidconnect.googleapis.com')) return json({ email: `owner-${S}@gmail.com` });
  if (/calendar\/v3\/calendars$/.test(u.split('?')[0]) && method === 'POST') return json({ id: 'ivy-bookings-cal' });
  if (/calendar\/v3\/calendars\/[^/]+\/events/.test(u) && method === 'GET') return json({ items: [] });
  if (/calendar\/v3\/calendars\/[^/]+\/events/.test(u)) return json({ id: 'pushed-event' });
  return json({});
};
const mark = () => calls.length;
const since = (m) => calls.slice(m);
const writes = (m) => since(m).filter((c) => c.url.includes('googleapis.com/calendar') && c.method !== 'GET');
const revokes = (m) => since(m).filter((c) => c.url.startsWith('https://oauth2.googleapis.com/revoke'));

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) { try { this.body = JSON.parse(s); } catch { this.body = s; } } return this; } };
}
async function call(handler, { method = 'GET', body, query = {}, userId, cookies = '' }) {
  const res = mockRes();
  await handler({ method, url: '/', query, body, headers: { 'content-type': 'application/json', origin: 'https://www.joinivy.ai', host: 'www.joinivy.ai', 'x-forwarded-for': '203.0.113.77',
    cookie: `ivy_session=${signSession(userId)}${cookies ? `; ${cookies}` : ''}` } }, res);
  return res;
}
const made = [];
async function mkOwner(tag, { token = null, calendarId = null, connectedAgo = '1 minute' } = {}) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`gimport-${tag}-${S}@example.com`}, 'x', 'Owner', NOW()) RETURNING id`;
  const w = await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at) VALUES (${u.rows[0].id}, 'WS', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`;
  await sql.query(`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, google_refresh_token_encrypted, google_calendar_id, google_email, google_connected_at)
    VALUES ($1, $2, $3, 'America/Los_Angeles', $4, $5, $6, ${token ? `NOW() - $7::interval` : 'NULL'})`,
    [w.rows[0].id, `Cal ${tag}`, `gimport-${tag}-${S}`, token ? encrypt(token) : null, calendarId, token ? `old-${tag}@gmail.com` : null, ...(token ? [connectedAgo] : [])]);
  made.push({ uid: u.rows[0].id, wid: w.rows[0].id });
  return { userId: u.rows[0].id, wid: w.rows[0].id };
}
const row = async (wid) => (await sql`SELECT google_refresh_token_encrypted AS token, google_calendar_id AS cal, google_email AS email, google_connected_at AS at FROM calendar_settings WHERE workspace_id = ${wid}`).rows[0];
async function mkBooking(wid, extra = {}) {
  const b = await sql.query(`INSERT INTO bookings (workspace_id, client_name, client_email, date, start_min, end_min, import_uid, google_event_id)
    VALUES ($1, 'Client One', 'client.one@example.com', CURRENT_DATE + 3, 600, 660, $2, $3) RETURNING id`, [wid, extra.importUid || null, extra.eventId || null]);
  return b.rows[0].id;
}
// The full round trip: ask to connect, come back from Google.
async function connectVia(owner, query = {}) {
  const c = await call(connect, { userId: owner.userId, query });
  const set = [].concat(c.headers['set-cookie'] || []);
  const cookies = set.map((x) => x.split(';')[0]).join('; ');
  const state = /gcal_state=([0-9a-f]+)/.exec(cookies)?.[1];
  const m = mark();
  const back = await call(callback, { userId: owner.userId, query: { code: 'auth-code', state }, cookies });
  return { c, back, m, cookies, set };
}

async function main() {
  await ensureSchemaApplied();

  console.log('\n[1] while calendar sync is switched off, every connection is import-only');
  assert(CALENDAR_SYNC_ENABLED === false && appSwitch.CALENDAR_SYNC_ENABLED === CALENDAR_SYNC_ENABLED, 'calendar sync is switched off, and the app and the server agree');
  const a = await mkOwner('a');
  let r = await connectVia(a, { purpose: 'import' });
  assert(r.c.statusCode === 200 && /^https:\/\/accounts\.google\.com\//.test(r.c.body.url) && r.c.body.purpose === 'import' && r.set.some((x) => /^gcal_purpose=import;.*HttpOnly/.test(x)), 'the import screen asks for an import-only connection');
  assert(r.back.statusCode === 302 && r.back.headers.location === 'https://www.joinivy.ai/clients?import=google&google=connected', `coming back from Google lands on the import, not on the Calendar (${r.back.headers.location})`);
  assert([].concat(r.back.headers['set-cookie']).some((x) => /^gcal_state=;/.test(x)) && [].concat(r.back.headers['set-cookie']).some((x) => /^gcal_purpose=;/.test(x)), 'and the one-time cookies are cleared');
  let now = await row(a.wid);
  assert(!!now.token && now.cal === null && now.email === `owner-${S}@gmail.com` && decrypt(now.token) === 'refresh-1' && !now.token.includes('refresh-1'), 'the connection is stored (encrypted) with NO calendar to write to');
  assert(writes(r.m).length === 0 && !since(r.m).some((c) => /calendar\/v3\/calendars(\?|$)/.test(c.url) && c.method === 'POST'), 'no "Ivy Bookings" calendar is made in the owner\'s Google account');
  // An older copy of the app, and the old Sync screen, do not say what they want.
  const b = await mkOwner('b');
  r = await connectVia(b, {});
  assert(r.c.body.purpose === 'import' && (await row(b.wid)).cal === null && writes(r.m).length === 0, 'a request that does not say what it is for is still import-only: nothing can start a sync while it is switched off');
  r = await connectVia(await mkOwner('b2'), { purpose: 'sync' });
  assert(r.c.body.purpose === 'import' && writes(r.m).length === 0, 'even asking for a sync by name gets an import-only connection');
  const forged = await mkOwner('forged');
  const fc = await call(connect, { userId: forged.userId, query: { purpose: 'import' } });
  const fstate = /gcal_state=([0-9a-f]+)/.exec([].concat(fc.headers['set-cookie']).join(';'))[1];
  let m = mark();
  const fb = await call(callback, { userId: forged.userId, query: { code: 'auth-code', state: fstate }, cookies: `gcal_state=${fstate}; gcal_purpose=sync` });
  assert(fb.headers.location.startsWith('https://www.joinivy.ai/clients?import=google') && (await row(forged.wid)).cal === null && writes(m).length === 0, 'nor does a tampered cookie turn it into a sync');
  const den = await mkOwner('denied');
  const dc = await call(connect, { userId: den.userId, query: { purpose: 'import' } });
  const db = await call(callback, { userId: den.userId, query: { error: 'access_denied' }, cookies: [].concat(dc.headers['set-cookie']).map((x) => x.split(';')[0]).join('; ') });
  assert(db.headers.location === 'https://www.joinivy.ai/clients?import=google&google=denied' && (await row(den.wid)).token === null, 'saying no at Google returns to the import with that said, and nothing is stored');
  const bad = await call(callback, { userId: den.userId, query: { code: 'x', state: 'not-the-state' }, cookies: 'gcal_state=something-else; gcal_purpose=import' });
  assert(/google=state-mismatch/.test(bad.headers.location) && (await row(den.wid)).token === null, 'a return that does not match the request is refused');

  console.log('\n[2] an import-only connection reads and never writes');
  const bookingId = await mkBooking(a.wid);
  m = mark();
  await syncOnBookingCreated({ workspaceId: a.wid, bookingId });
  await syncOnBookingUpdated({ workspaceId: a.wid, bookingId });
  assert(writes(m).length === 0 && (await sql`SELECT google_event_id FROM bookings WHERE id = ${bookingId}`).rows[0].google_event_id === null, 'a new or changed booking is NOT copied to Google');
  m = mark();
  let list = await call(googleEvents, { userId: a.userId, query: { days: '30' } });
  assert(list.statusCode === 200 && list.body.connected === true && writes(m).length === 0 && since(m).some((c) => c.method === 'GET' && /calendars\/primary\/events/.test(c.url)), 'the import can list the owner\'s events, by reading only');
  let st = await call(status, { userId: a.userId });
  const left = (new Date(st.body.disconnectsAt).getTime() - Date.now()) / 3600e3;
  assert(st.body.connected === true && st.body.importOnly === true && st.body.copying === false && st.body.syncAvailable === false && left > IMPORT_CONNECTION_HOURS - 0.1 && left <= IMPORT_CONNECTION_HOURS, `the app is told what kind of connection it is and when it ends (in ${left.toFixed(1)} hours)`);
  assert(!JSON.stringify(st.body).includes(now.token) && !/refresh/i.test(JSON.stringify(st.body)), 'the stored key to the owner\'s Google account never leaves the server');
  // A sync that lapsed (Google access was withdrawn) must not come back by importing.
  const lapsed = await mkOwner('lapsed', { calendarId: 'old-ivy-cal' });
  r = await connectVia(lapsed, { purpose: 'import' });
  const lb = await mkBooking(lapsed.wid);
  m = mark();
  await syncOnBookingCreated({ workspaceId: lapsed.wid, bookingId: lb });
  assert((await row(lapsed.wid)).cal === null && writes(m).length === 0, 'a business whose earlier sync had lapsed does not get it back by importing');
  // A live sync is left as it is.
  const live = await mkOwner('live', { token: 'live-refresh', calendarId: 'ivy-cal-live' });
  r = await connectVia(live, { purpose: 'import' });
  assert((await row(live.wid)).cal === 'ivy-cal-live' && !since(r.m).some((c) => /calendar\/v3\/calendars(\?|$)/.test(c.url) && c.method === 'POST'), 'a business with a working sync keeps it, and no second calendar is made');

  console.log('\n[3] it ends by itself after a day, and can be ended at any time');
  const old = await mkOwner('old', { token: 'old-refresh', connectedAgo: '25 hours' });
  const fresh = await mkOwner('fresh', { token: 'fresh-refresh', connectedAgo: '23 hours' });
  m = mark();
  st = await call(status, { userId: old.userId });
  assert(st.body.connected === false && (await row(old.wid)).token === null && revokes(m).length === 1 && /token=old-refresh/.test(revokes(m)[0].url), 'after 24 hours the connection is gone the moment anyone looks, and Google is told to withdraw Ivy\'s access');
  assert((await call(status, { userId: fresh.userId })).body.connected === true, 'one made 23 hours ago is still there');
  const old2 = await mkOwner('old2', { token: 'old2-refresh', connectedAgo: '30 hours' });
  assert((await loadGoogleImportAccess(old2.wid)).connected === false && (await row(old2.wid)).token === null, 'an expired connection cannot be used to read the calendar either');
  list = await call(googleEvents, { method: 'POST', userId: old2.userId, body: { events: [{ id: 'evt1', clientName: 'A' }] } });
  assert(list.statusCode === 409, 'or to import from it');
  const old3 = await mkOwner('old3', { token: 'old3-refresh', connectedAgo: '3 days' });
  const oldSync = await mkOwner('oldsync', { token: 'sync-refresh', calendarId: 'ivy-cal-sync', connectedAgo: '90 days' });
  m = mark();
  const dropped = await expireImportConnections();
  assert(dropped >= 1 && (await row(old3.wid)).token === null && revokes(m).some((c) => /old3-refresh/.test(c.url)), 'the hourly job drops the ones nobody came back to');
  assert((await row(oldSync.wid)).cal === 'ivy-cal-sync' && !!(await row(oldSync.wid)).token && !!(await row(fresh.wid)).token, 'and never touches a sync, or an import connection that still has time');
  assert(/const importsDropped = await expireImportConnections\(\)/.test(read('api/cron/google-busy-sync.js')), 'that job runs it every hour');
  // Ended by the owner.
  const imported = await mkBooking(a.wid, { importUid: 'google:evt-abc', eventId: 'evt-abc' });
  m = mark();
  const off = await call(disconnect, { method: 'POST', userId: a.userId, body: {} });
  now = await row(a.wid);
  assert(off.statusCode === 200 && off.body.connected === false && now.token === null && now.email === null && revokes(m).length === 1, '"Disconnect now" ends it straight away');
  assert((await sql`SELECT google_event_id FROM bookings WHERE id = ${imported}`).rows[0].google_event_id === 'evt-abc', 'appointments already imported keep their link to the owner\'s own event (so they are never doubled later)');

  console.log('\n[4] a business that already has a sync is told, and can stop it');
  st = await call(status, { userId: live.userId });
  assert(st.body.connected === true && st.body.copying === true && st.body.importOnly === false && st.body.disconnectsAt === null, 'the app is told bookings are being copied to Google');
  const pushed = await mkBooking(live.wid);
  m = mark();
  await syncOnBookingCreated({ workspaceId: live.wid, bookingId: pushed });
  assert(writes(m).length === 1 && (await sql`SELECT google_event_id FROM bookings WHERE id = ${pushed}`).rows[0].google_event_id === 'pushed-event', 'an existing sync keeps working until the owner stops it (nothing is switched off behind their back)');
  const liveImported = await mkBooking(live.wid, { importUid: 'google:evt-live', eventId: 'evt-live' });
  await call(disconnect, { method: 'POST', userId: live.userId, body: {} });
  const after = (await sql`SELECT id, google_event_id FROM bookings WHERE id = ANY(${[pushed, liveImported]}::uuid[])`).rows;
  assert((await row(live.wid)).token === null && (await row(live.wid)).cal === null && after.find((x) => x.id === pushed).google_event_id === null && after.find((x) => x.id === liveImported).google_event_id === 'evt-live', 'stopping it forgets the copies Ivy made, not the owner\'s own imported events');
  const nb = await mkBooking(live.wid);
  m = mark();
  await syncOnBookingCreated({ workspaceId: live.wid, bookingId: nb });
  assert(writes(m).length === 0, 'and from then on nothing is copied');
  const d = describeConnection(null);
  assert(d.connected === false && d.copying === false && d.importOnly === false && d.disconnectsAt === null, 'a business with no Google connection is described as exactly that');
  const stranger = await mkOwner('stranger');
  await call(disconnect, { method: 'POST', userId: stranger.userId, body: {} });
  assert(!!(await row(fresh.wid)).token, 'one business disconnecting never touches another\'s connection');

  console.log('\n[5] the screens and the marketing wording');
  const imp = read('src/features/clients/import/AppointmentsImport.jsx');
  assert(/api\.get\('\/calendar\/google\/connect\?purpose=import'\)/.test(imp) && /Ivy only reads your calendar, to list your events for you to pick from\. It does not add or change\s+anything in Google, and the connection ends by itself after 24 hours\./.test(imp), 'before connecting, the import says what Ivy will and will not do');
  assert(/data-google-import-connection="import"/.test(imp) && /for this import only\. Ivy reads your calendar and never\s+adds or changes anything in it\./.test(imp) && /Disconnect now/.test(imp), 'once connected, it says so again with a "Disconnect now"');
  assert(/data-google-import-connection="copying"/.test(imp) && /are copied into its "Ivy Bookings" calendar/.test(imp), 'and tells a business with a sync that its bookings are being copied');
  assert(!/After connecting you land on your Calendar/.test(imp), 'the old "come back to Clients, Import" instruction is gone');
  const clients = read('src/features/clients/Clients.jsx');
  assert(/params\.get\('import'\) === 'google'/.test(clients) && /initialMode=\{importOpen\?\.mode \|\| 'menu'\}/.test(clients), 'coming back from Google opens the import on its Google step');
  const cal = read('src/features/calendar/Calendar.jsx'); const notice = read('src/features/calendar/GoogleCopyNotice.jsx');
  assert(/<GoogleCopyNotice\/>/.test(cal) && /import \{ CALENDAR_SYNC_ENABLED \} from '\.\.\/\.\.\/lib\/calendarSync\.js';/.test(cal) && !/const CALENDAR_SYNC_ENABLED =/.test(cal), 'the Calendar page uses the one switch and carries the notice');
  assert(/if \(!status\?\.copying\) return null;/.test(notice) && /New and changed bookings are copied into the "Ivy Bookings" calendar in your Google account/.test(notice) && /api\.post\('\/calendar\/google\/disconnect', \{\}\)/.test(notice) && /Yes, disconnect/.test(notice), 'the notice shows only when bookings are being copied, says so, and can stop it (after asking once)');
  const integ = read('src/features/marketing/IntegrationsPage.jsx').replace(/^\s*\/\/.*$/gm, '');
  assert(!/Two-way sync|CalDAV|iCal feed|busy times block/i.test(integ) && /name: 'Add to calendar'/.test(integ) && /name: 'Calendar import'/.test(integ), 'the Integrations page lists only what works today for calendars');
  const marketing = ['src/features/marketing/site/SiteHome.jsx', 'src/features/marketing/site/SiteFeatures.jsx', 'src/features/marketing/site/SitePricing.jsx', 'src/features/marketing/site/SiteTour.jsx', 'src/features/marketing/IntegrationsPage.jsx', 'public/llms.txt', 'public/llms-full.txt'];
  const claims = /calendar sync|two-way sync|Google Calendar sync|CalDAV|iCal feed|on your Google Calendar too|read-only subscription/i;
  const offenders = marketing.filter((f) => claims.test(read(f).replace(/^\s*\/\/.*$/gm, '')));
  assert(offenders.length === 0, `no marketing page says calendars sync while sync is switched off (${offenders.join(', ') || 'none'})`);
  const guide = read('api/_lib/ivy.js');
  assert(!/Calendar → "Sync" button → Connect Google/.test(guide) && /There is no "Sync" button, so never send anyone to one/.test(guide), 'Ivy no longer sends owners to a Sync button that is not there');
  for (const f of ['src/features/calendar/GoogleCopyNotice.jsx']) assert(!/[–—]/.test(read(f).replace(/\/\/.*$/gm, '')), 'no dashes in what people read');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const { uid, wid } of made) {
    await sql`DELETE FROM workspaces WHERE id = ${wid}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
