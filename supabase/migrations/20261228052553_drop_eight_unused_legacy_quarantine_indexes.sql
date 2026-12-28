-- WORK-2026122521: the record of a change production already has. It never runs there.
-- Production's history lists this version, applied 2026-12-28 05:25 UTC.
-- Without this file, `supabase db push` refuses every later migration.
--
-- Drops eight non-unique indexes of the old price table that had no recorded use, 0.77 GB together.
-- No rows are touched. provider_offers_idempotency_key_idx stays: it is the table's only rule
-- against duplicate prices.
--
-- What ran in production also refused if an index was unique, or used since December 7. Those checks
-- were for that one run. They would fail on a database that has used an index, so they aren't here.
-- md5 of the recorded statement: ad8c90666e10fc0ac5ab55858018a072.
-- NO-PRECONDITION-REQUIRED: it creates nothing, so no existing object could be overwritten. Each drop is `if exists`.
set lock_timeout = '3s';
-- lint-override: drop-index
drop index if exists public.idx_provider_offers_closing_snapshot_id_desc;
drop index if exists public.provider_offers_provider_event_idx;
drop index if exists public.provider_offers_bookmaker_key_idx;
drop index if exists public.provider_offers_provider_key_idx;
drop index if exists public.idx_provider_offers_is_closing;
drop index if exists public.idx_provider_offers_closing_recent_snapshot_desc;
drop index if exists public.provider_offers_opening_scan_idx;
drop index if exists public.idx_provider_offers_unclosed_event_snapshot_desc;
reset lock_timeout;
