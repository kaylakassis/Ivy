# Backup and restore

What protects Ivy's data, what does not, and the exact steps to get it back.
Read the first two sections now. Do the drill in section 4 once, soon, and
then every quarter: a backup nobody has restored is a hope, not a backup.

## 1. What is protected today

| Data | Where it lives | What protects it |
| --- | --- | --- |
| Everything in the database: accounts, clients, bookings, invoices, messages, settings | Neon Postgres | Neon keeps a rolling history of every change and can restore to any moment inside its **history window**. |
| Uploaded files: logos, photos, signed documents, attachments | Vercel Blob | **Nothing.** Vercel's documentation says deleting a file is permanent, and there is no version history or undelete. |
| Payments, payouts, cards | Stripe | Stripe holds these. Ivy only stores references to them. |
| Code and database structure | GitHub | Every version is in git. `scripts/migrate.mjs` rebuilds the structure at each deploy. |
| Secrets and settings | Vercel environment variables | Not backed up anywhere. Keep a copy of the names and where each value comes from in your password manager. |

### Check these two settings in Neon (5 minutes, do it now)

1. **How far back can you restore?** Neon console, your project, Settings,
   then the history window (also called the restore window). Neon's
   documentation gives the maximum as 6 hours on the Free plan, 7 days on
   Launch and 30 days on Scale, and says paid plans start at 1 day until you
   raise it. A bad change you notice after the window has passed cannot be
   undone from Neon's history.
   **Recommended: at least 7 days.** Longer history is billed by size.
2. **Which plan is the project on?** If it is the Free plan, 6 hours is the
   most you can have. That is too short for a business that takes payments:
   a problem introduced on Friday evening is unrecoverable by Saturday
   morning.

Write the answers here so the next person does not have to look:

- Plan: `__________`
- History window: `__________`
- Checked on: `__________`

Sources: [Neon: history window](https://neon.com/docs/postgres/backup-restore/history-window),
[Neon: backups](https://neon.com/docs/postgres/backup-restore/backups),
[Vercel Blob SDK reference](https://vercel.com/docs/vercel-blob/using-blob-sdk).
Plans and limits change, so trust the console over this page.

## 2. What is not protected

- **Anything older than the history window.** The only protection is a dump
  you took yourself (section 3).
- **Losing the Neon project or account** (deleted by mistake, billing lapse,
  account takeover). The history lives inside the project and goes with it.
  Only an off-site dump survives this.
- **Uploaded files.** If a file is deleted from Vercel Blob it is gone. The
  database row that pointed to it can be restored, the file cannot. Ivy has
  a cleanup job that deletes files nothing points to any more
  (`api/cron/blob-prune.js`), so a file whose record was deleted by mistake
  is removed for good the next time that job runs.
- **A mistake copied faithfully.** A restore brings back the data as it was
  at one moment. Anything entered after that moment is not in the copy and
  has to be re-entered or copied across by hand.

## 3. Off-site backups (a dump you hold)

This covers the two gaps Neon's history cannot: old mistakes and losing the
project. One command, run from a checkout of this repository.

**You need:** Node 22, `npm ci` done, and PostgreSQL client tools at least as
new as the database (`pg_dump --version`; macOS `brew install libpq`, Ubuntu
`sudo apt-get install postgresql-client`). Tools newer than the database are
fine: the restore check prints a note that the newer tool tried to switch off a
setting the database does not have, which is harmless.

**The address:** Neon console, Connect, switch **off** "Connection pooling",
copy the address. The tools refuse a pooled address (one with `-pooler` in
the host) because dumps do not work through the pooler.

Type the address without it landing in your shell history:

```bash
read -rs BACKUP_SOURCE_URL && export BACKUP_SOURCE_URL
```

Paste the address, press Enter, then:

```bash
node scripts/backup-dump.mjs --out backups
```

It only reads. It writes two files into `backups/` (ignored by git):

- `ivy-<date>T<time>Z.dump`: the whole database.
- `ivy-<date>T<time>Z.dump.manifest.json`: the row count of every table, the
  newest row in each, and a checksum of the dump. The counts and the dump
  come from the same frozen instant, so a restore can be checked row for
  row even though the app kept running.

**Where to keep them.** The dump contains every customer's personal data.
Encrypt it and store it away from Neon and Vercel, for example in an
encrypted disk image or a private bucket with encryption switched on. Keep
both files together. Never commit them, email them or paste them anywhere.

**How often.** Weekly is a sensible start, plus one before any risky change
(a large import, a migration that rewrites data). Keep the last four weekly
dumps and one per month for a year, unless your own policy says otherwise.

## 4. The restore drill (prove a backup works)

Do this once now and once a quarter. It takes about 15 minutes and touches
nothing live.

1. In Neon, create a **new, empty** database to restore into. The simplest
   way is a new project called `ivy-restore-drill`, so nothing can be
   confused with production. Copy its direct address.
2. Point the tool at it:

   ```bash
   read -rs RESTORE_TARGET_URL && export RESTORE_TARGET_URL
   ```

3. Restore the newest dump and check it:

   ```bash
   node scripts/restore-check.mjs --dump backups/ivy-<date>T<time>Z.dump
   ```

4. Read the result. `PASS` means every table, every row count, the newest
   row in each table, every index and every constraint matched the backup,
   and the basic rules held (no business without an owner, no client,
   invoice or booking without a business, no two accounts sharing an email).
   It also prints how long the restore took. That time is how long Ivy would
   be down, at the least, if you ever had to do this for real.
5. Write the result in the log at the bottom of this page.
6. Delete the scratch project in Neon.

The tool cannot damage anything: it refuses a database that already has
tables, the database the backup was taken from, and the database in
`DATABASE_URL`. It never deletes or overwrites.

`FAIL` lists exactly what differs. Treat that dump as unusable, take a new
one, and run the drill again.

## 5. When something has gone wrong

Stay calm and do not "fix" data by hand first: every write makes the
restore point harder to choose.

### A. Data was deleted or damaged in the last few days

Use Neon's history. Do **not** restore over the live database as the first
step.

1. Work out the last moment the data was good. Deploy times are on the
   GitHub Actions page; the admin audit log shows who did what and when.
2. In Neon: Branches, create a **new branch from a past moment** (pick a time
   a minute before the damage). This is a full copy as of that moment and
   leaves production alone.
3. Check the copy without changing it:

   ```bash
   read -rs RESTORE_TARGET_URL && export RESTORE_TARGET_URL
   ```

   ```bash
   node scripts/restore-check.mjs --inspect
   ```

   It prints the newest rows in the copy, which tells you whether you picked
   the right moment, and fails if the copy is not intact.
4. Then choose:
   - **A few records were lost** (one client, one invoice): copy those rows
     from the branch back into production. Everything entered since stays.
     This is nearly always the right choice.
   - **The whole database is wrong** (a bad migration, mass deletion): use
     Neon's restore on the main branch to that moment. Neon keeps the state
     from just before the restore as a backup branch, so it can be undone.
     Everything entered after the chosen moment is lost from the live
     database, so tell customers what window is affected. Card payments
     taken in that window still exist in Stripe and need their invoices
     marked paid again: the Stripe dashboard is the record of what was paid.
5. Delete the temporary branch when you are done.

### B. The damage is older than the history window, or the Neon project is gone

Use the newest off-site dump from before the damage.

1. Create a new Neon project and an empty database.
2. Run the restore check into it (section 4, steps 2 to 4). On `PASS` you
   have a working copy as of that dump.
3. For lost records, copy them across as in A. For a lost project, set
   `DATABASE_URL` in Vercel to the new database's **pooled** address and
   redeploy. The deploy applies any newer structure changes on top.
4. Everything since the dump is missing. That is the reason for taking them
   weekly.

### C. An uploaded file was deleted

It cannot be recovered from Vercel. Ask the owner or client to upload it
again. Signed documents are the one exception worth knowing about: the
signer was emailed a copy when they signed.

### Who to tell

If personal data was lost, exposed or altered, you may have a legal duty to
notify the people affected and a regulator within a short deadline (72 hours
under GDPR). Get advice before deciding it does not apply.

## 6. Drill log

| Date | Backup used | Restore time | Result | Who |
| --- | --- | --- | --- | --- |
| | | | | |

## 7. What would make this better

Not done, listed so it is a choice rather than an oversight:

- **Automatic weekly dumps.** A scheduled job that runs `backup-dump.mjs` and
  stores the file encrypted in a bucket you own. It needs a storage account
  and a key, which is why it is not set up here.
- **Keeping deleted uploads for 30 days** instead of deleting them at once,
  by moving them to a holding area first. This is the only way to make
  uploads recoverable on Vercel Blob.
