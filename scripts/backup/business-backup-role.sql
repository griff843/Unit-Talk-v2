-- The backup's own login: it can read every table and change none.
-- Run by the owner, once, in the production project's SQL editor. business-backup-setup.mjs prints this with
-- __VERIFIER__ filled in. The verifier is a one-way SCRAM hash: Supabase logs role changes in full, so the
-- password itself must never be written here. Production DDL is owner-reserved: agents must not run this.
--
-- bypassrls is needed because every table has row security on; without it a backup would miss rows.
-- business-backup.sh refuses to run if this login ever gains write access.
begin;
create role business_backup_reader login bypassrls nocreatedb nocreaterole noreplication connection limit 6 password '__VERIFIER__';
grant pg_read_all_data to business_backup_reader;
alter role business_backup_reader set default_transaction_read_only = on;
commit;
-- Undo: drop role business_backup_reader;
