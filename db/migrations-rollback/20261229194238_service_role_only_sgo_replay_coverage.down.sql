-- Undo 20261229194238_service_role_only_sgo_replay_coverage: restores the earlier (open) access.
-- Run only with owner approval.

BEGIN;

ALTER VIEW public.sgo_replay_coverage
  RESET (security_invoker);

REVOKE ALL PRIVILEGES ON TABLE public.sgo_replay_coverage
  FROM PUBLIC;

DO $$
DECLARE
  role_name text;
  priv text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.sgo_replay_coverage FROM %I',
        role_name
      );
      EXECUTE format(
        'GRANT ALL PRIVILEGES ON TABLE public.sgo_replay_coverage TO %I',
        role_name
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid = 'public.sgo_replay_coverage'::regclass
      AND reloptions IS NOT NULL
      AND EXISTS (SELECT 1 FROM unnest(reloptions) o WHERE o LIKE 'security_invoker%')
  ) THEN
    RAISE EXCEPTION 'sgo_replay_coverage still has security_invoker after rollback';
  END IF;

  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      FOREACH priv IN ARRAY ARRAY[
        'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
      ] LOOP
        IF NOT has_table_privilege(role_name, 'public.sgo_replay_coverage', priv) THEN
          RAISE EXCEPTION 'sgo_replay_coverage rollback end-state wrong: % lacks %',
            role_name, priv;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END
$$;

COMMIT;
