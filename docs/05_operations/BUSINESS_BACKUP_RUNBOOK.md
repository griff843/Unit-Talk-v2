# Business backup

A daily encrypted copy of Unit Talk's business records in Cloudflare R2, separate from Supabase.
It implements the R2 target in [`docs/ops/backup-dr-policy.md`](../ops/backup-dr-policy.md). Work order: WORK-2026122991.

**Status: prepared, not running.** It is operational only after one real backup has been downloaded from R2 and restored in isolation.

## What it does

`.github/workflows/business-backup.yml` runs at 09:43 UTC:

1. Reads production in one consistent snapshot, with a login that can read everything and change nothing.
2. Restores that dump into a throwaway PostgreSQL 17 on the runner and compares structure, permissions, row counts and row contents with production.
3. Only then encrypts it and uploads it. A failed or stopped run messages the ops alert channel, if its webhook is set.

| | |
|---|---|
| Covered | Every table in `public` and `supabase_migrations`, all structure, roles (without passwords), and scheduled jobs and live-update tables (as lists) |
| Structure only | Price history, current and staged prices, raw provider replies, odds snapshots, run history. Rows a saved record points to are kept. |
| Not covered | Supabase settings, extensions, Edge Functions, secrets, uploaded files, sign-in accounts. The last two and Vault are empty today; the backup stops if that changes. |
| Most data you can lose | About 24 hours, or since the last good run |

The login can't change a business table. Supabase lets any login that can reach `cron` add a scheduled job; one added by this login would run with its own read-only rights.

## Missed backups

A failed run alerts from GitHub. GitHub can also skip a scheduled run, which alerts nobody, so
`deploy/monitoring/business-backup-watch.sh` runs hourly on the application server and messages the ops channel when the
newest good run on `main` is over 30 hours old. If it can't reach GitHub, it judges by the last good run it saw.
The *Deploy Monitoring* workflow installs it. Run that after the first good backup, or it alerts until there is one. It can't alert while that server is down.

## Recovery point

| Objective | Source | Met? |
|---|---|---|
| Second-provider copy no older than 24 hours | `docs/ops/backup-dr-policy.md` | Nearly: a daily run that starts late can leave a longer gap |
| App database: lose at most 15 minutes | `contracts/backup-policy-v1.md`, written for the self-hosted Hetzner database that was deferred | No. Only Supabase's point-in-time recovery add-on gives this on the current database, and it is off (dashboard, 2026-12-29) |
| App database: back in service within 2 hours | same contract | Not proven: a restore into a hosted project has not been rehearsed |
| Restore check after every migration | same contract | Only by the next daily run, or by starting one by hand |

This backup covers losing the Supabase project or account, or damage found late. It does not replace point-in-time recovery.
Turning that on is a paid owner decision, best made before members pay.

## Why Cloudflare R2 as well as Hetzner

R2 is the approved second provider. It is separate from both the database host and the application host, with a key limited to one
bucket and a lock on recent copies. The Hetzner bucket
`unit-talk-prod-backups` is empty and nothing writes to it (console, 2026-12-29), so nothing is duplicated.

## Set up (once)

The operator does these steps. The owner authorizes the storage key, the secrets, the production login and the merge.

1. **Cloudflare.** Create a private R2 bucket, for example `unit-talk-business-backups`. In its settings add a
   *bucket lock* of 30 days, so a leaked key cannot delete recent copies, and a *lifecycle rule* that deletes objects after 90 days.
2. **GitHub and keys.** From a checkout of this change, run
   `node scripts/backup/business-backup-setup.mjs <session pooler host> <Cloudflare account ID> <bucket>`. It needs `gh` and `gpg`.
   **Run it on the owner's own computer.** Never send the key file through chat or leave it on another machine.
   It creates the login's password and the encryption key, and stores what the job needs in a main-only GitHub environment.
3. **Storage key (owner).** Create an R2 API token with *Object Read & Write* on that bucket only. Paste its two values into the
   `business-backup` environment as `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
4. **Private key (owner).** Save the key file step 2 writes in your password manager. No backup can be read without it, and it is
   stored nowhere else. Keep the file until step 7.
5. **Production login.** Run the SQL step 2 prints in the production project. This is the only production change.
6. Merge, start *Business Backup* by hand once, and check that it is green. Then run *Deploy Monitoring* to install the missed-backup check.
7. Run the restore test below **with the key copied back out of your password manager**. Once it passes, delete the key file.

## Restore test

1. Download the newest object under `db-backups/` from the bucket.
2. `bash scripts/backup/business-restore-test.sh <file>.gpg <private-key>.asc` (needs Docker and gpg).

It passes when it prints `Restore matches production`. Repeat every three months and after a PostgreSQL upgrade.

## Restore for real

1. Create a new Supabase project, with its automatic row security option off (the backup brings its own). Never restore over production.
2. Give it the new project's session pooler connection string without saving it in shell history, then run the same script:
   ```bash
   read -rs RESTORE_TARGET_URL && export RESTORE_TARGET_URL
   bash scripts/backup/business-restore-test.sh <file>.gpg <private-key>.asc --into-new-project
   unset RESTORE_TARGET_URL
   ```
   It restores in one transaction and runs the same comparison. Do not use the project if it reports a difference.
3. Set passwords for the application logins you need. Turn on `pg_cron` and re-create the jobs listed in `backup_info.cron_jobs`.
   Add the tables listed in `backup_info.publication_tables` back to their publications.
4. Point the services at the new project, then drop the `backup_info` schema and delete any copy of the key you made.

Restoring into a hosted Supabase project has not been rehearsed. The checks so far use plain PostgreSQL 17.

## Test it

`bash scripts/backup/business-backup-drill.sh` proves the backup on made-up data, including that it refuses altered files and unsafe logins. Run it on Linux or in WSL.

## Turn it off

Remove the `business-backup-watch` lines from `deploy-monitoring.yml` and from the server's crontab (otherwise the next monitoring deploy puts it back), disable the workflow, run `drop role business_backup_reader;` in production, and revoke the R2 token.
