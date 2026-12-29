# Business backup

A daily encrypted copy of Unit Talk's business records in Cloudflare R2, separate from Supabase.
It implements the R2 target in [`docs/ops/backup-dr-policy.md`](../ops/backup-dr-policy.md). Work order: WORK-2026122991.

**Status: prepared, not running.** It starts once the owner has done the setup below and this is on `main`.

## What it does

`.github/workflows/business-backup.yml` runs at 09:43 UTC:

1. Reads production in one consistent snapshot, with a login that can read everything and change nothing.
2. Restores that dump into a throwaway PostgreSQL 17 on the runner and compares structure, permissions, row counts and row contents with production.
3. Only then encrypts it and uploads it. A failure at any step messages the ops alert channel.

| | |
|---|---|
| Covered | Every table in `public` and `supabase_migrations`, all structure, roles (without passwords), and scheduled jobs (as a list) |
| Structure only | Price history, current and staged prices, raw provider replies, odds snapshots, run history. Rows a saved record points to are kept. |
| Not covered | Supabase settings, Edge Functions, secrets, uploaded files, sign-in accounts. The last two and Vault are empty today; the backup stops if that changes. |
| Most data you can lose | About 24 hours, or since the last good run |

Limits: GitHub can start scheduled runs late or skip one, and a run that never starts sends no alert.
`scripts/backup/backup-verify.sh` checks that a copy from the last 24 hours exists.

## Set up (owner, once)

1. **Cloudflare.** Create a private R2 bucket, for example `unit-talk-business-backups`. In its settings add a
   *bucket lock* of 30 days, so a leaked key cannot delete recent copies, and a *lifecycle rule* that deletes objects after
   90 days. Create an R2 API token with *Object Read & Write* on that bucket only.
2. **GitHub and keys.** From a checkout of this change, run `node scripts/backup/business-backup-setup.mjs`.
   It needs `gh` and `gpg`. It asks for the bucket details and Supabase's session pooler host, creates the login's
   password and the encryption key, and stores them in a main-only GitHub environment.
3. **Private key.** Move the key file it writes to your password manager and delete the file. No backup can be read without it, and it is stored nowhere else.
4. **Production login.** Run the SQL it prints in the production project's SQL editor. This is the only production change.

After merge, start *Business Backup* by hand once and check that it is green.

## Restore test

1. Download the newest object under `db-backups/` from the bucket.
2. `scripts/backup/business-restore-test.sh <file>.gpg <private-key>.asc` (needs Docker and gpg).

It passes when it prints `Restore matches production`. Repeat every three months and after a PostgreSQL upgrade.

## Restore for real

1. Create a new Supabase project. Never restore over production.
2. Decrypt the file, then run `RESTORE_TARGET_URL=... scripts/backup/business-restore.sh business.sql.gz` with PostgreSQL 17 programs.
   It restores in one transaction and runs the same comparison. Do not use the project if it reports a difference.
3. Set passwords for the application logins you need, and re-create the jobs listed in `backup_info.cron_jobs`.
4. Point the services at the new project, then drop the `backup_info` schema.

Restoring into a hosted Supabase project has not been rehearsed. The checks so far use plain PostgreSQL 17.

## Test it

`scripts/backup/business-backup-drill.sh` proves the backup on made-up data, including that it refuses altered files and unsafe logins.

## Turn it off

Disable the workflow, run `drop role business_backup_reader;` in production, and revoke the R2 token.
