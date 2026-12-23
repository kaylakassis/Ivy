// "Permanently deleted" means everything the business owned.
//
// The retention purge deleted rows by a column named workspace_id. A
// shop page belongs to its business through owner_workspace_id, so the
// shared public page (name, address, phone, photos) stayed up after its
// owner's data was "permanently deleted". And one delete that failed
// stopped the whole run: every business after it in the queue kept its
// data, with no retry order and nothing reported.
//
//   [1] the purge takes the business's shop page with it; other
//       businesses' pages, memberships and bookings are untouched
//   [2] which columns count as "belongs to the business"
//   [3] a delete that fails first time because another table still
//       points at the rows is retried after the others
//   [4] a business whose data cannot be deleted is left exactly as it
//       was (not marked deleted, no record, tried again next run) and
//       does not stop the businesses after it
//
// Run: node --import ./tests/bootstrap.mjs ./tests/retention-purge-shops.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import * as retention from '../api/_lib/dataRetention.js';

const { purgeDue, purgeWorkspaceData, runDataRetention, RETAINED_TABLES } = retention;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const d = (days) => new Date(Date.now() + days * 864e5);
const n = async (q) => Number((await q).rows[0].n);
const userIds = [];
const BLOCK = `retention_block_${S}`, DEP = `zz_retention_dep_${S}`;

async function ws(tag, cols = {}) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`rps-${tag}-${S}@example.com`}, 'x', 'Owner Person', NOW()) RETURNING id, email`;
  userIds.push(u.rows[0].id);
  const keys = Object.keys(cols);
  const w = await sql.query(
    `INSERT INTO workspaces (owner_id, name${keys.map((k) => `, ${k}`).join('')}) VALUES ($1, $2${keys.map((_, i) => `, $${i + 3}`).join('')}) RETURNING id`,
    [u.rows[0].id, `${tag} Studio`, ...keys.map((k) => cols[k])],
  );
  return { id: w.rows[0].id, ownerId: u.rows[0].id, email: u.rows[0].email };
}
const lapsed = (dueHoursAgo) => ({ subscription_status: 'cancelled', subscription_period_end: d(-10), converted_at: d(-60), data_deletion_at: new Date(Date.now() - dueHoursAgo * 3600e3) });
const live = { subscription_status: 'active', subscription_period_end: d(20), converted_at: d(-60) };
async function shop(owner, tag, status = 'published') {
  const id = (await sql`INSERT INTO shops (owner_workspace_id, slug, name, address_label, phone, status, published_at)
    VALUES (${owner.id}, ${`rps-${tag}-${S}`}, ${`${tag} Collective`}, '12 High Street', '+15550100', ${status}, NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO shop_members (shop_id, workspace_id, status, role, joined_at) VALUES (${id}, ${owner.id}, 'active', 'owner', NOW())`;
  return id;
}
const join = (shopId, w) => sql`INSERT INTO shop_members (shop_id, workspace_id, status, role, joined_at) VALUES (${shopId}, ${w.id}, 'active', 'member', NOW())`;
const row = async (id) => (await sql`SELECT * FROM workspaces WHERE id = ${id}`).rows[0];
const audits = (w) => n(sql`SELECT COUNT(*)::int n FROM audit_events WHERE target_user_id = ${w.ownerId} AND action = 'workspace.retention_purge'`);

async function main() {
  await ensureSchemaApplied();
  // Other suites leave businesses in this database that come due as days
  // pass; settle them so this run only sees its own.
  await sql`UPDATE workspaces w SET data_deletion_at = NULL FROM users u
             WHERE u.id = w.owner_id AND u.email NOT LIKE ${`rps-%-${S}@example.com`}
               AND w.data_purged_at IS NULL AND w.data_deletion_at <= NOW()`;

  console.log('\n[1] the shop page goes with the business');
  const P = await ws('gone', lapsed(3));
  const M = await ws('member', live);
  const O = await ws('other', live);
  const pShop = await shop(P, 'gone');
  await join(pShop, M);
  const oShop = await shop(O, 'other');
  await join(oShop, P);
  await join(oShop, M);
  await sql`INSERT INTO clients (workspace_id, name) VALUES (${P.id}, 'Pat Client')`;
  const mClient = (await sql`INSERT INTO clients (workspace_id, name) VALUES (${M.id}, 'Mel Client') RETURNING id`).rows[0].id;
  const mBooking = (await sql`INSERT INTO bookings (workspace_id, client_id, client_name, date, start_min, end_min, shop_id)
    VALUES (${M.id}, ${mClient}, 'Mel Client', CURRENT_DATE + 3, 600, 660, ${pShop}) RETURNING id`).rows[0].id;
  const invite = (await sql`INSERT INTO comp_invites (email, claimed_workspace_id) VALUES (${`rps-inv-${S}@example.com`}, ${P.id}) RETURNING id`).rows[0].id;

  let purged = await purgeDue();
  const W = await row(P.id);
  assert(purged >= 1 && !!W.data_purged_at && !W.data_deletion_at, `the due business was purged (${purged})`);
  assert(await n(sql`SELECT COUNT(*)::int n FROM clients WHERE workspace_id = ${P.id}`) === 0, 'its clients are gone');
  assert(await n(sql`SELECT COUNT(*)::int n FROM shops WHERE owner_workspace_id = ${P.id}`) === 0, 'and so is the shop page it owned');
  assert(await n(sql`SELECT COUNT(*)::int n FROM shops WHERE slug = ${`rps-gone-${S}`}`) === 0, 'its public address no longer leads anywhere');
  assert(await n(sql`SELECT COUNT(*)::int n FROM shop_members WHERE shop_id = ${pShop}`) === 0, 'nobody is listed on a page that no longer exists');
  const audit = (await sql`SELECT meta FROM audit_events WHERE target_user_id = ${P.ownerId} AND action = 'workspace.retention_purge'`).rows;
  assert(audit.length === 1 && audit[0].meta.tables.shops === 1 && audit[0].meta.tables.clients === 1, `the record of the purge counts the shop page (${JSON.stringify(audit[0]?.meta?.tables || {}).slice(0, 120)})`);
  // Everyone else.
  assert(await n(sql`SELECT COUNT(*)::int n FROM shops WHERE id = ${oShop}`) === 1, 'another business\'s shop page is untouched');
  assert(await n(sql`SELECT COUNT(*)::int n FROM shop_members WHERE shop_id = ${oShop} AND workspace_id = ${P.id}`) === 0, 'the purged business is no longer listed on it');
  assert(await n(sql`SELECT COUNT(*)::int n FROM shop_members WHERE shop_id = ${oShop} AND workspace_id IN (${O.id}, ${M.id})`) === 2, 'its other members are');
  const b = (await sql`SELECT shop_id, workspace_id FROM bookings WHERE id = ${mBooking}`).rows[0];
  assert(!!b && b.workspace_id === M.id && b.shop_id === null, 'a member\'s booking that came through the deleted page is still theirs');
  assert(await n(sql`SELECT COUNT(*)::int n FROM clients WHERE workspace_id = ${M.id}`) === 1, 'and so are that member\'s clients');
  assert(await n(sql`SELECT COUNT(*)::int n FROM comp_invites WHERE id = ${invite}`) === 1, 'the operator\'s record of a comp invite is kept');
  assert((await purgeDue()) === 0, 'a second run has nothing to do');

  console.log('\n[2] what belongs to a business');
  const cols = typeof retention.workspaceOwnedColumns === 'function' ? await retention.workspaceOwnedColumns() : [];
  const has = (t, c) => cols.some((x) => x.table_name === t && x.column_name === c);
  assert(has('shops', 'owner_workspace_id'), 'a shop page, through owner_workspace_id');
  assert(has('clients', 'workspace_id') && has('bookings', 'workspace_id') && has('shop_members', 'workspace_id'), 'everything with a workspace_id, as before');
  assert(!has('comp_invites', 'claimed_workspace_id'), 'not a column that is only cleared when a business goes');
  assert(cols.length > 50 && !cols.some((x) => RETAINED_TABLES.has(x.table_name) || x.table_name === 'workspaces' || /^admin_real_/.test(x.table_name)), 'never the retained operator records, the workspace itself or the reporting views');
  const fks = (await sql`
    SELECT k.conrelid::regclass::text AS t, a.attname AS c FROM pg_constraint k
      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
     WHERE k.contype = 'f' AND k.confrelid = 'workspaces'::regclass AND k.confdeltype = 'c'`).rows
    .filter((x) => !RETAINED_TABLES.has(x.t));
  const missed = fks.filter((x) => !has(x.t, x.c));
  assert(fks.length > 50 && missed.length === 0, `every column that is deleted with a workspace is covered (${fks.length} checked${missed.length ? ', missing ' + missed.map((x) => `${x.t}.${x.c}`).join(', ') : ''})`);

  console.log('\n[3] a delete that has to wait for another table');
  // This table points at clients (no cascade) and sorts after it, so the
  // first attempt to delete the clients is refused.
  await sql.query(`CREATE TABLE ${DEP} (id SERIAL PRIMARY KEY, workspace_id UUID NOT NULL, client_id UUID NOT NULL REFERENCES clients(id))`);
  const R = await ws('retry', lapsed(2));
  const rc = (await sql`INSERT INTO clients (workspace_id, name) VALUES (${R.id}, 'Rae Client') RETURNING id`).rows[0].id;
  await sql.query(`INSERT INTO ${DEP} (workspace_id, client_id) VALUES ($1, $2)`, [R.id, rc]);
  let threw = null;
  let deleted = null;
  try { deleted = await purgeWorkspaceData(R.id); } catch (e) { threw = e; }
  assert(!threw && deleted?.clients === 1 && deleted?.[DEP] === 1, `it is tried again after the others and succeeds (${threw ? threw.message.slice(0, 90) : 'ok'})`);
  assert(await n(sql`SELECT COUNT(*)::int n FROM clients WHERE workspace_id = ${R.id}`) === 0 && !!(await row(R.id)).data_purged_at, 'the business is fully purged');
  await sql.query(`DROP TABLE IF EXISTS ${DEP}`);

  console.log('\n[4] a business whose data cannot be deleted');
  // Points at a client and has no workspace_id: nothing in the purge can
  // clear it, so deleting that client is refused every time.
  await sql.query(`CREATE TABLE ${BLOCK} (id SERIAL PRIMARY KEY, client_id UUID NOT NULL REFERENCES clients(id))`);
  const stuck = await ws('stuck', lapsed(30));   // due longest: first in the queue
  const after = await ws('after', lapsed(1));
  const sc = (await sql`INSERT INTO clients (workspace_id, name) VALUES (${stuck.id}, 'Sam Client') RETURNING id`).rows[0].id;
  await sql.query(`INSERT INTO ${BLOCK} (client_id) VALUES ($1)`, [sc]);
  await sql`INSERT INTO clients (workspace_id, name) VALUES (${after.id}, 'Ada Client')`;
  await shop(after, 'after');
  const logged = [];
  const origErr = console.error; console.error = (...a) => logged.push(a.join(' '));
  let result = null; threw = null;
  try { result = await runDataRetention(); } catch (e) { threw = e; }
  console.error = origErr;
  assert(!threw, `the run finishes (${threw ? threw.message.slice(0, 90) : 'ok'})`);
  const A2 = await row(after.id);
  assert(!!A2.data_purged_at && await n(sql`SELECT COUNT(*)::int n FROM clients WHERE workspace_id = ${after.id}`) === 0
    && await n(sql`SELECT COUNT(*)::int n FROM shops WHERE owner_workspace_id = ${after.id}`) === 0, 'the business after it in the queue is purged');
  const St = await row(stuck.id);
  assert(!St.data_purged_at && !!St.data_deletion_at && St.name === 'stuck Studio', 'the stuck one is not marked deleted and is still due');
  assert(await audits(stuck) === 0, 'nothing records it as purged (so its owner is not told it was)');
  assert(await n(sql`SELECT COUNT(*)::int n FROM clients WHERE id = ${sc}`) === 1, 'the row that could not be deleted is still there, not half-hidden');
  assert(result?.purged >= 1 && result?.purgeFailed === 1, `the run reports it (${JSON.stringify({ purged: result?.purged, purgeFailed: result?.purgeFailed })})`);
  assert(logged.some((l) => l.includes(stuck.id) && /clients/.test(l)), 'with the business and the table in the log');
  // The cause is fixed: the next run finishes it.
  await sql.query(`DROP TABLE IF EXISTS ${BLOCK}`);
  const stats = {};
  purged = await purgeDue(stats);
  const St2 = await row(stuck.id);
  assert(purged === 1 && !!St2.data_purged_at && (stats.failed || 0) === 0 && await audits(stuck) === 1, 'once the cause is fixed, the next run deletes it and records it');

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
}
main().catch((e) => { console.error(e); fail++; }).finally(async () => {
  await sql.query(`DROP TABLE IF EXISTS ${DEP}`).catch(() => {});
  await sql.query(`DROP TABLE IF EXISTS ${BLOCK}`).catch(() => {});
  for (const id of userIds) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  process.exit(fail === 0 ? 0 : 1);
});
