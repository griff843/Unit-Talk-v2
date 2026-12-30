-- PRIVILEGE-ONLY-VIEW: public.sgo_replay_coverage security_invoker=true anon=none authenticated=none service_role=select
-- Make public.sgo_replay_coverage service-role-only. Same shape as UTV2-1980 (PR #1775).
-- Underlying tables already give service_role SELECT, and service_role bypasses
-- row security, so server-side readers see the same rows.
-- Undo: db/migrations-rollback/20261229210400_service_role_only_sgo_replay_coverage.down.sql

BEGIN;

ALTER VIEW public.sgo_replay_coverage
  SET (security_invoker = true);

REVOKE ALL PRIVILEGES ON TABLE public.sgo_replay_coverage
  FROM PUBLIC;

DO $$
DECLARE
  role_name text;
  priv text;
  expected boolean;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.sgo_replay_coverage FROM %I',
        role_name
      );
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT ON TABLE public.sgo_replay_coverage TO service_role';
  END IF;

  -- Fail-closed end-state check for every role that exists.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid = 'public.sgo_replay_coverage'::regclass
      AND 'security_invoker=true' = ANY (coalesce(reloptions, ARRAY[]::text[]))
  ) THEN
    RAISE EXCEPTION 'sgo_replay_coverage is not security_invoker after migration';
  END IF;

  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      FOREACH priv IN ARRAY ARRAY[ -- lint-override: truncate (privilege name, not a TRUNCATE statement)
        'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
      ] LOOP
        expected := (role_name = 'service_role' AND priv = 'SELECT');
        IF has_table_privilege(role_name, 'public.sgo_replay_coverage', priv)
           IS DISTINCT FROM expected THEN
          RAISE EXCEPTION 'sgo_replay_coverage end-state wrong: % % expected % ',
            role_name, priv, expected;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END
$$;

COMMIT;
