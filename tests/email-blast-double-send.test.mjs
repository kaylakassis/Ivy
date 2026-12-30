// An operator email blast cannot go out twice.
//
// The five-minute cooldown between blasts was read from the audit record
// of the last blast, and that record is written only after every email
// has been sent (a run takes up to a minute). A second request arriving
// while the first was still sending (a double click, the form open in
// two tabs, a retry after a slow response) found no record and emailed
// everyone again.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/email-blast-double-send.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import handler, { loadSegment } from '../api/admin/email-blast.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const delivered = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) {
    await sleep(120);   // a mail provider that takes a moment, like the real one
    delivered.push(JSON.parse(init.body || '{}'));
    return { ok: true, status: 200, json: async () => ({ id: 'e_1' }), text: async () => '{}' };
  }
  return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
};
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const mine = (subject) => delivered.filter((m) => m.subject === subject && [].concat(m.to || []).some((t) => t.includes(`-${S}@`)));

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
async function blast(adminId, body) {
  const res = mockRes();
  await handler({ method: 'POST', url: '/api/admin/email-blast', query: {}, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie: `ivy_session=${signSession(adminId)}` } }, res);
  return res;
}
const ids = [];
async function mkUser(tag, type) {
  const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type)
    VALUES (${`blast2-${tag}-${S}@example.com`}, 'x', ${tag}, NOW(), ${type}) RETURNING id`).rows[0].id;
  ids.push(id);
  // An operator is an account on the SUPER_ADMIN_EMAIL allowlist; the
  // user_type label alone opens nothing (api/_lib/admin.js).
  if (type === 'super_admin') process.env.SUPER_ADMIN_EMAIL = [process.env.SUPER_ADMIN_EMAIL, `blast2-${tag}-${S}@example.com`].filter(Boolean).join(',');
  return id;
}

async function run() {
  await ensureSchemaApplied();
  const origWarn = console.warn; console.warn = () => {};
  const admin = await mkUser('admin', 'super_admin');
  const admin2 = await mkUser('admin2', 'super_admin');
  const PEOPLE = 6;
  for (let i = 0; i < PEOPLE; i++) await mkUser(`aff${i}`, 'affiliate');
  const msg = (subject) => ({ segment: 'affiliate', purpose: 'service', subject, html: '<p>Hello</p>' });

  console.log('\n[1] the same blast sent twice at once goes out once');
  const subj1 = `Service notice ${S} one`;
  const both = await Promise.all([blast(admin, msg(subj1)), blast(admin, msg(subj1))]);
  const codes = both.map((r) => r.statusCode).sort().join(',');
  assert(codes === '200,400', `one is sent, the other refused (${codes})`);
  assert(mine(subj1).length === PEOPLE, `each of the ${PEOPLE} people gets it once, not twice (${mine(subj1).length} emails)`);
  const refused = both.find((r) => r.statusCode === 400);
  assert(/Cooldown/.test(refused?.body?.error || '') && /wait \d+s/.test(refused?.body?.error || ''), `the refusal says how long to wait ("${refused?.body?.error}")`);
  const three = await Promise.all([blast(admin2, msg(`${subj1} b`)), blast(admin2, msg(`${subj1} b`)), blast(admin2, msg(`${subj1} b`))]);
  assert(three.filter((r) => r.statusCode === 200).length === 1 && mine(`${subj1} b`).length === PEOPLE, 'three at once: still once');

  console.log('\n[2] the cooldown itself');
  let r = await blast(admin, msg(`Service notice ${S} two`));
  assert(r.statusCode === 400 && /Cooldown/.test(r.body?.error || '') && mine(`Service notice ${S} two`).length === 0, 'a second blast inside five minutes is refused and sends nothing');
  r = await blast(admin, { ...msg(`Service notice ${S} two`), dryRun: true });
  assert(r.statusCode === 200 && r.body?.dryRun === true && r.body?.recipients >= PEOPLE, 'a dry run is never limited');
  const held = (await sql`SELECT EXTRACT(EPOCH FROM (until - started_at))::int AS len, EXTRACT(EPOCH FROM (NOW() - started_at)) AS age FROM cooldowns WHERE key = ${`email-blast:${admin}`}`.catch(() => ({ rows: [] }))).rows[0];
  assert(held?.len === 300 && Number(held?.age) > 0.5, 'the wait is five minutes from the blast that went out; refused tries and dry runs do not stretch it');
  await sql`UPDATE cooldowns SET started_at = NOW() - INTERVAL '301 seconds', until = NOW() - INTERVAL '1 second' WHERE key = ${`email-blast:${admin}`}`.catch(() => {});
  r = await blast(admin, msg(`Service notice ${S} three`));
  assert(r.statusCode === 200 && r.body?.sent >= PEOPLE && mine(`Service notice ${S} three`).length === PEOPLE, 'five minutes later the next blast goes out');
  const audits = (await sql`SELECT COUNT(*)::int AS n FROM audit_events WHERE actor_user_id = ${admin} AND action = 'email_blast'`).rows[0].n;
  assert(audits === 2, `every blast that went out is in the audit log, with its counts (${audits})`);

  console.log('\n[3] things that send nothing do not start the wait');
  await sql`DELETE FROM cooldowns WHERE key = ${`email-blast:${admin}`}`.catch(() => {});
  r = await blast(admin, { ...msg('x'), segment: 'nope' });
  r = await blast(admin, { ...msg('x'), subject: '' });
  let empty = null;
  for (const seg of ['beta', 'sponsored', 'client-only', 'business-trial']) {
    if ((await loadSegment(seg, { marketingOnly: true })).length === 0) { empty = seg; break; }
  }
  if (empty) {
    r = await blast(admin, { segment: empty, subject: `Nobody ${S}`, html: '<p>x</p>' });
    assert(r.statusCode === 200 && r.body?.recipients === 0, `a blast to a segment with nobody in it (${empty}) sends nothing`);
  } else console.log('  (every segment has leftover people in this database; empty-segment check skipped)');
  r = await blast(admin, msg(`Service notice ${S} four`));
  assert(r.statusCode === 200 && mine(`Service notice ${S} four`).length === PEOPLE, 'a rejected form, or a blast to nobody, does not make the real one wait');

  console.warn = origWarn;
  for (const id of ids) { await sql`DELETE FROM cooldowns WHERE key = ${`email-blast:${id}`}`.catch(() => {}); await sql`DELETE FROM audit_events WHERE actor_user_id = ${id}`.catch(() => {}); await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {}); }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
