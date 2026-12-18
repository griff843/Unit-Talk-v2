-- WORK-2026121536: forward partition coverage for public.provider_offer_history, kept current
-- by a recurring owner-run provisioner. Supersedes #1451 (UTV2-1736), whose fixed
-- 2026-07-01..2026-11-24 range is entirely in the past.
--
-- PRODUCTION TRUTH (zfzdnfwdarxucxtaojxm, read-only, 2026-12-12 13:31Z):
--   * provider_offer_history: RANGE (snapshot_at), 60 daily partitions
--     [2026-05-02, 2026-07-01), no DEFAULT partition, owner postgres.
--   * Every insert at or after 2026-07-01 fails ("no partition of relation found").
--   * Neither ingestor write path can create a partition: service_role does not own
--     the parent and has no CREATE on public, and ensure_provider_offer_history_partition()
--     is SECURITY INVOKER. Coverage is therefore only ever as deep as the last
--     owner-run provisioning, which is how it lapsed in the first place.
--
-- WHAT THIS MIGRATION DOES
--   1. Creates public.provision_provider_offer_history_forward(p_from date, p_days integer):
--      idempotent, creates only missing daily partitions in the LEAN shape (the parent's
--      3 inherited indexes, matching the 47 most recent production partitions and the
--      2026-08-27 PM index-shape decision recorded in #1451). It never drops, detaches,
--      prunes, or touches retention. It refuses (42P07) when a target name is occupied
--      by anything that is not an attached partition of provider_offer_history, and
--      refuses to provision the past (backfill is a separate decision) or a window that
--      starts more than 31 days ahead.
--      It is SECURITY INVOKER with a pinned search_path and EXECUTE for its owner only:
--      no API role can call it. The cron job below runs it as the table owner.
--   2. Provisions UTC today .. today + 60, inclusive. The daily job keeps that depth, so
--      the apply day does not have to match the day ingestion starts.
--   3. Schedules pg_cron job `provider-offer-history-forward-provision` (00:17 UTC daily)
--      to keep UTC today .. today + 60 covered. Guarded on pg_cron being installed, so a
--      scratch Postgres without it still applies the rest.
--   4. Retention guard: makes both legacy drop functions refuse (55000). They drop daily
--      partitions without checking that the day was archived. pg_cron job 5 calls the first
--      as the owner, and the ingestor's finite-cycle path calls it as service_role. Governed
--      pruning (warehouse_retention_*) uses neither. Signature, owner and grants are kept.
--   5. Asserts, fail closed: full coverage of the provisioned window, no DEFAULT
--      partition, no EXECUTE on the provisioner for PUBLIC/anon/authenticated/service_role,
--      both drop functions refusing, and (where pg_cron exists) the job is active and runs
--      as the parent table's owner.
--
-- WHY NOT ensure_provider_offer_history_partitions(): it adds 6 per-partition indexes
-- (including the is_opening/is_closing partial indexes). Measured index:heap 2.93 vs
-- 0.90 for the lean shape, roughly doubling bytes per ingested day. Restoring them is a
-- CLV/product decision and is not made here.
--
-- NOT IN SCOPE: any pruning or retention window (pg_cron job 5 stays inactive and untouched), backfill of
-- 2026-07-01 .. today, the 5,768 pending April provider_offer_staging rows, and
-- provider activation. Production apply is a separate owner authorization.
--
-- FAIL-CLOSED-PRECONDITION: public.provision_provider_offer_history_forward(date, integer)

BEGIN;

DO $precondition$
DECLARE
  v_existing oid := to_regprocedure('public.provision_provider_offer_history_forward(date, integer)');
BEGIN
  IF v_existing IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42723',
      MESSAGE = 'public.provision_provider_offer_history_forward(date, integer) already exists; refusing to replace a provisioner this migration did not create.';
  END IF;

  IF to_regclass('public.provider_offer_history') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42P01',
      MESSAGE = 'public.provider_offer_history must exist before its provisioner can be installed.';
  END IF;
END;
$precondition$;

DO $precondition_cron$
DECLARE
  v_taken boolean := false;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE $sql$SELECT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'provider-offer-history-forward-provision')$sql$
      INTO v_taken;
  END IF;
  IF v_taken THEN
    RAISE EXCEPTION USING ERRCODE = '42710',
      MESSAGE = 'pg_cron job provider-offer-history-forward-provision already exists; refusing to overwrite a schedule this migration did not create.';
  END IF;
END;
$precondition_cron$;

-- The rollback restores the two legacy bodies from the reviewed source. Refuse if production
-- no longer holds exactly those bodies, because the rollback would then be wrong.
DO $precondition_drop_fns$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.drop_old_provider_offer_history_partitions(integer)', '9cfd7d3da8a30da28e32aae3f0e16aa7'),
    ('public.drop_provider_offer_history_partitions_before(date)', '13d2def07e97b9239c7bc0b3b4d76905')
  ) v(sig, body_md5) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure(r.sig) AND md5(replace(prosrc, chr(13), '')) = r.body_md5) THEN
      RAISE EXCEPTION USING ERRCODE = '55000',
        MESSAGE = format('%s is missing or its body is not the reviewed one; refusing because the rollback could not restore it', r.sig);
    END IF;
  END LOOP;
END;
$precondition_drop_fns$;

CREATE FUNCTION public.provision_provider_offer_history_forward(p_from date, p_days integer)
RETURNS TABLE(partition_day date, outcome text)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
-- Creating a partition locks the parent against reads and writes. Give up rather than queue
-- behind a long query and block everyone else. The next daily run tries again.
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_today date := (now() AT TIME ZONE 'UTC')::date;
  v_day   date;
  v_name  text;
  v_oid   oid;
BEGIN
  IF p_from IS NULL OR p_days IS NULL OR p_days < 1 OR p_days > 120 THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = format('provision_provider_offer_history_forward: p_days must be 1..120 and p_from non-null (got %s, %s)', p_from, p_days);
  END IF;
  IF p_from < v_today OR p_from > v_today + 31 THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = format('provision_provider_offer_history_forward: p_from %s must lie in [%s, %s]: provisioning past days (backfill) or more than 31 days ahead is a separate decision', p_from, v_today, v_today + 31);
  END IF;

  FOR v_day IN SELECT gs::date FROM generate_series(p_from, p_from + (p_days - 1), INTERVAL '1 day') gs LOOP
    v_name := format('provider_offer_history_p%s', to_char(v_day, 'YYYYMMDD'));
    v_oid  := to_regclass(format('public.%I', v_name));

    IF v_oid IS NULL THEN
      EXECUTE format(
        'CREATE TABLE public.%I PARTITION OF public.provider_offer_history FOR VALUES FROM (%L) TO (%L)',
        v_name,
        (v_day::timestamp AT TIME ZONE 'UTC'),
        ((v_day + 1)::timestamp AT TIME ZONE 'UTC')
      );
      partition_day := v_day; outcome := 'created';
      RETURN NEXT;
    ELSIF EXISTS (
      SELECT 1 FROM pg_inherits i
      WHERE i.inhrelid = v_oid AND i.inhparent = 'public.provider_offer_history'::regclass
    ) THEN
      partition_day := v_day; outcome := 'exists';
      RETURN NEXT;
    ELSE
      RAISE EXCEPTION USING ERRCODE = '42P07',
        MESSAGE = format('relation public.%I exists and is NOT an attached partition of public.provider_offer_history; refusing rather than reporting coverage that does not exist', v_name);
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.provider_offer_history'::regclass
      AND pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT'
  ) THEN
    RAISE EXCEPTION 'a DEFAULT partition exists on provider_offer_history; forbidden (fail-closed invariant)';
  END IF;
END;
$fn$;

COMMENT ON FUNCTION public.provision_provider_offer_history_forward(date, integer) IS
  'WORK-2026121536: idempotent lean-shape forward partition provisioner for provider_offer_history. Creates only; never drops or prunes. Owner-only EXECUTE; run daily by pg_cron as the table owner.';

REVOKE ALL ON FUNCTION public.provision_provider_offer_history_forward(date, integer) FROM PUBLIC;

DO $privs$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.provision_provider_offer_history_forward(date, integer) FROM %I', v_role);
    END IF;
  END LOOP;
END
$privs$;

-- Initial provisioning: UTC today .. today + 60, inclusive.
SELECT count(*) FROM public.provision_provider_offer_history_forward((now() AT TIME ZONE 'UTC')::date, 61);

-- Recurring provisioner, run by pg_cron as the user that schedules it (the table owner).
DO $schedule$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE $sql$
      SELECT cron.schedule(
        'provider-offer-history-forward-provision',
        '17 0 * * *',
        $cmd$SELECT count(*) FROM public.provision_provider_offer_history_forward((now() AT TIME ZONE 'UTC')::date, 61)$cmd$
      )
    $sql$;
  END IF;
END
$schedule$;

-- Retention guard. CREATE OR REPLACE keeps owner and grants.
CREATE OR REPLACE FUNCTION public.drop_old_provider_offer_history_partitions(p_retention_days integer DEFAULT 7)
RETURNS TABLE(partitions_dropped integer, cutoff_date date)
LANGUAGE plpgsql
AS $fn$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000',
    MESSAGE = 'retired: drops provider_offer_history partitions without archive verification. Use the warehouse_retention_* path.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.drop_provider_offer_history_partitions_before(p_cutoff_day date)
RETURNS TABLE(dropped_partition text, dropped boolean)
LANGUAGE plpgsql
AS $fn$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000',
    MESSAGE = 'retired: drops provider_offer_history partitions without archive verification. Use the warehouse_retention_* path.';
END;
$fn$;

-- Fail-closed end-state assertions.
DO $assert$
DECLARE
  v_today      date := (now() AT TIME ZONE 'UTC')::date;
  v_end        date := v_today + 60;
  v_refused    integer := 0;
  v_missing    integer;
  v_role       text;
  v_cron_ok    boolean;
BEGIN
  SELECT count(*) INTO v_missing
  FROM generate_series(v_today, v_end, INTERVAL '1 day') d
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.provider_offer_history'::regclass
      AND c.relname = format('provider_offer_history_p%s', to_char(d, 'YYYYMMDD'))
  );
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'provider_offer_history coverage incomplete: % day(s) missing in % .. %', v_missing, v_today, v_end;
  END IF;

  -- The cutoff is far in the past, so a body that still worked would drop nothing here.
  BEGIN
    PERFORM public.drop_provider_offer_history_partitions_before(DATE '1970-01-01');
  EXCEPTION WHEN object_not_in_prerequisite_state THEN v_refused := v_refused + 1;
  END;
  BEGIN
    PERFORM public.drop_old_provider_offer_history_partitions(20000);
  EXCEPTION WHEN object_not_in_prerequisite_state THEN v_refused := v_refused + 1;
  END;
  IF v_refused <> 2 THEN
    RAISE EXCEPTION 'retention guard incomplete: % of 2 legacy drop functions refuse', v_refused;
  END IF;

  IF has_function_privilege('public', 'public.provision_provider_offer_history_forward(date, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC holds EXECUTE on provision_provider_offer_history_forward';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role)
       AND has_function_privilege(v_role, 'public.provision_provider_offer_history_forward(date, integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'role % holds EXECUTE on provision_provider_offer_history_forward', v_role;
    END IF;
  END LOOP;

  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE $sql$
      SELECT EXISTS (
        SELECT 1 FROM cron.job j
        WHERE j.jobname = 'provider-offer-history-forward-provision'
          AND j.active
          AND j.username = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.provider_offer_history'::regclass)
      )
    $sql$ INTO v_cron_ok;
    IF NOT v_cron_ok THEN
      RAISE EXCEPTION 'pg_cron job provider-offer-history-forward-provision is missing, inactive, or not run as the table owner';
    END IF;
  END IF;
END
$assert$;

COMMIT;
