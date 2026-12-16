-- WORK-2026121533: public.ingest_database_bytes(), a read-only database size reading for the
-- ingestor's storage stop (WORK-2026121518).
--
-- The ingestor reaches Postgres only through PostgREST, which cannot call the built-in size
-- function. Without this function the ingestor treats the size as unreadable and stops itself,
-- so apply this migration before ingestion is turned on.
--
-- Additive: one function, no table, index, policy or data change. It depends on no other
-- pending migration. SECURITY INVOKER, pinned search_path, EXECUTE for service_role only.
-- Supabase's default privileges grant new functions to anon and authenticated, so both are
-- revoked by name as well as through PUBLIC. Roles are checked first, so this also applies on
-- the plain scratch Postgres that CI uses.
--
-- Production apply is a separate owner authorization.
--
-- FAIL-CLOSED-PRECONDITION: public.ingest_database_bytes()

BEGIN;

DO $precondition$
BEGIN
  IF to_regprocedure('public.ingest_database_bytes()') IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42723',
      MESSAGE = 'public.ingest_database_bytes() already exists; refusing to replace a function this migration did not create.';
  END IF;
END
$precondition$;

CREATE FUNCTION public.ingest_database_bytes()
RETURNS bigint
LANGUAGE sql
SET search_path = pg_catalog
AS $fn$ SELECT pg_database_size(current_database()) $fn$;

-- The rollback drops the function only while this marker is on it.
COMMENT ON FUNCTION public.ingest_database_bytes() IS
  'WORK-2026121533: size of this database in bytes. Read by the ingestor storage stop (WORK-2026121518).';

REVOKE ALL ON FUNCTION public.ingest_database_bytes() FROM PUBLIC;

DO $grants$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.ingest_database_bytes() FROM %I', v_role);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.ingest_database_bytes() TO service_role;
  END IF;
END
$grants$;

DO $assert$
DECLARE
  v_role text;
BEGIN
  IF coalesce(public.ingest_database_bytes(), 0) <= 0 THEN
    RAISE EXCEPTION 'ingest_database_bytes() did not return a size';
  END IF;
  IF has_function_privilege('public', 'public.ingest_database_bytes()', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC holds EXECUTE on ingest_database_bytes';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role)
       AND has_function_privilege(v_role, 'public.ingest_database_bytes()', 'EXECUTE') THEN
      RAISE EXCEPTION 'role % holds EXECUTE on ingest_database_bytes', v_role;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role')
     AND NOT has_function_privilege('service_role', 'public.ingest_database_bytes()', 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role lacks EXECUTE on ingest_database_bytes';
  END IF;
END
$assert$;

COMMIT;
