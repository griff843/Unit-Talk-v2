-- Rollback for 20261021100000_work_2026121536_offer_history_forward_provisioner.sql (WORK-2026121536).
--
-- Reverses exactly what the forward migration adds, and nothing else:
--   * unschedules pg_cron job provider-offer-history-forward-provision (if pg_cron exists);
--   * drops public.provision_provider_offer_history_forward(date, integer);
--   * restores both legacy drop functions to their exact earlier bodies. This re-opens the
--     unarchived drop path, so keep pg_cron job 5 inactive after a rollback;
--   * detaches and drops EMPTY daily partitions dated after 2026-06-30 -- the partitions the
--     provisioner creates. The 60 pre-existing production partitions (2026-05-02 ..
--     2026-06-30) are outside that range by construction and are never touched.
--   * REFUSES to drop a partition that holds rows: that partition is data. It stays
--     attached with its rows intact and a NOTICE is raised.
-- It creates no DEFAULT partition and does not alter the parent table.

BEGIN;

-- Detaching locks the parent table. Give up rather than block everyone behind a long query.
SET LOCAL lock_timeout = '5s';

-- Refuse unless the provisioner is the one this migration created.
DO $owned$
BEGIN
  IF coalesce(obj_description(to_regprocedure('public.provision_provider_offer_history_forward(date, integer)'), 'pg_proc'), '')
     NOT LIKE 'WORK-2026121536:%' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'public.provision_provider_offer_history_forward(date, integer) is absent or was not created by WORK-2026121536; refusing to roll back.';
  END IF;
END
$owned$;

DO $unschedule$
DECLARE
  v_jobid bigint;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE $sql$SELECT jobid FROM cron.job WHERE jobname = 'provider-offer-history-forward-provision'$sql$ INTO v_jobid;
    IF v_jobid IS NOT NULL THEN
      EXECUTE 'SELECT cron.unschedule($1)' USING v_jobid;
    END IF;
  END IF;
END
$unschedule$;

DROP FUNCTION public.provision_provider_offer_history_forward(date, integer);

-- Original bodies, copied from the baseline schema and checked against production by md5.
CREATE OR REPLACE FUNCTION public.drop_old_provider_offer_history_partitions(p_retention_days integer DEFAULT 7) RETURNS TABLE(partitions_dropped integer, cutoff_date date)
    LANGUAGE plpgsql
    AS $_$
DECLARE
  v_cutoff_date date;
  v_dropped_count integer := 0;
  part record;
  v_partition_day date;
BEGIN
  IF p_retention_days < 1 THEN
    RAISE EXCEPTION 'p_retention_days must be >= 1';
  END IF;

  v_cutoff_date := (timezone('utc', now()) - make_interval(days => p_retention_days))::date;

  FOR part IN
    SELECT child.relname AS partition_name
    FROM pg_inherits
    JOIN pg_class parent ON pg_inherits.inhparent = parent.oid
    JOIN pg_class child  ON pg_inherits.inhrelid  = child.oid
    JOIN pg_namespace ns ON child.relnamespace     = ns.oid
    WHERE ns.nspname    = 'public'
      AND parent.relname = 'provider_offer_history'
  LOOP
    IF part.partition_name ~ '^provider_offer_history_p[0-9]{8}$' THEN
      v_partition_day := to_date(right(part.partition_name, 8), 'YYYYMMDD');
      IF v_partition_day < v_cutoff_date THEN
        -- lint-override: drop-table
        EXECUTE format('DROP TABLE IF EXISTS public.%I', part.partition_name);
        v_dropped_count := v_dropped_count + 1;
      END IF;
    END IF;
  END LOOP;

  RETURN QUERY
  SELECT
    v_dropped_count,
    v_cutoff_date;
END;
$_$;

CREATE OR REPLACE FUNCTION public.drop_provider_offer_history_partitions_before(p_cutoff_day date) RETURNS TABLE(dropped_partition text, dropped boolean)
    LANGUAGE plpgsql
    AS $_$
DECLARE
  part record;
  v_partition_day date;
BEGIN
  FOR part IN
    SELECT child.relname AS partition_name
    FROM pg_inherits
    JOIN pg_class parent ON pg_inherits.inhparent = parent.oid
    JOIN pg_class child ON pg_inherits.inhrelid = child.oid
    JOIN pg_namespace ns ON child.relnamespace = ns.oid
    WHERE ns.nspname = 'public'
      AND parent.relname = 'provider_offer_history'
  LOOP
    IF part.partition_name ~ '^provider_offer_history_p[0-9]{8}$' THEN
      v_partition_day := to_date(right(part.partition_name, 8), 'YYYYMMDD');
      IF v_partition_day < p_cutoff_day THEN
        -- lint-override: drop-table
        EXECUTE format('DROP TABLE IF EXISTS public.%I', part.partition_name);
        dropped_partition := part.partition_name;
        dropped := true;
        RETURN NEXT;
      END IF;
    END IF;
  END LOOP;
END;
$_$;

-- The baseline and production store the first body with CRLF line endings. Put those back too.
DO $line_endings$
BEGIN
  EXECUTE replace(pg_get_functiondef('public.drop_old_provider_offer_history_partitions(integer)'::regprocedure), chr(10), chr(13) || chr(10));
END
$line_endings$;

DO $restored$
BEGIN
  IF (SELECT count(*) FROM pg_proc p JOIN (VALUES
        ('public.drop_old_provider_offer_history_partitions(integer)', 'e00b86854d4bae774fb9aecb9808f9ad'),
        ('public.drop_provider_offer_history_partitions_before(date)', '13d2def07e97b9239c7bc0b3b4d76905')
      ) v(sig, body_md5) ON p.oid = to_regprocedure(v.sig) AND md5(p.prosrc) = v.body_md5) <> 2 THEN
    RAISE EXCEPTION 'legacy drop functions were not restored to their original bodies';
  END IF;
END
$restored$;

DO $rollback$
DECLARE
  r         record;
  v_rows    bigint;
  v_dropped integer := 0;
  v_refused integer := 0;
BEGIN
  -- An insert that has not committed yet is not counted below. Wait for it first, and hold
  -- off new ones until this commits. The lock covers every partition as well.
  LOCK TABLE public.provider_offer_history IN ACCESS EXCLUSIVE MODE;
  FOR r IN
    SELECT c.relname
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.provider_offer_history'::regclass
      AND c.relname ~ '^provider_offer_history_p[0-9]{8}$'
      AND to_date(right(c.relname, 8), 'YYYYMMDD') > DATE '2026-06-30'
    ORDER BY c.relname
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', r.relname) INTO v_rows;
    IF v_rows > 0 THEN
      RAISE NOTICE 'REFUSED: % holds % row(s); leaving attached', r.relname, v_rows;
      v_refused := v_refused + 1;
      CONTINUE;
    END IF;
    EXECUTE format('ALTER TABLE public.provider_offer_history DETACH PARTITION public.%I', r.relname);
    EXECUTE format('DROP TABLE public.%I', r.relname);  -- lint-override: drop-table
    v_dropped := v_dropped + 1;
  END LOOP;
  RAISE NOTICE 'rollback: dropped=% refused=%', v_dropped, v_refused;
END
$rollback$;

COMMIT;
