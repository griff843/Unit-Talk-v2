-- Rollback for WORK-2026121533. Removes public.ingest_database_bytes() and nothing else.
-- An ingestor that checks storage stops itself once this is gone, so stop ingestion first.
-- It refuses unless the function carries this migration's marker.

BEGIN;

DO $owned$
BEGIN
  IF coalesce(obj_description(to_regprocedure('public.ingest_database_bytes()'), 'pg_proc'), '')
     NOT LIKE 'WORK-2026121533:%' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'public.ingest_database_bytes() is absent or was not created by WORK-2026121533; refusing to drop it.';
  END IF;
END
$owned$;

DROP FUNCTION public.ingest_database_bytes();

COMMIT;
