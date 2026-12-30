-- Undo 20261229194237_service_role_only_canonical_reference_bootstrap_summary: restores the earlier (open) access.
-- Run only with owner approval.

BEGIN;

ALTER VIEW public.canonical_reference_bootstrap_summary
  RESET (security_invoker);

REVOKE ALL PRIVILEGES ON TABLE public.canonical_reference_bootstrap_summary
  FROM PUBLIC;

DO $$
DECLARE
  role_name text;
  priv text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.canonical_reference_bootstrap_summary FROM %I',
        role_name
      );
      EXECUTE format(
        'GRANT ALL PRIVILEGES ON TABLE public.canonical_reference_bootstrap_summary TO %I',
        role_name
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid = 'public.canonical_reference_bootstrap_summary'::regclass
      AND reloptions IS NOT NULL
      AND EXISTS (SELECT 1 FROM unnest(reloptions) o WHERE o LIKE 'security_invoker%')
  ) THEN
    RAISE EXCEPTION 'canonical_reference_bootstrap_summary still has security_invoker after rollback';
  END IF;

  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      FOREACH priv IN ARRAY ARRAY[
        'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
      ] LOOP
        IF NOT has_table_privilege(role_name, 'public.canonical_reference_bootstrap_summary', priv) THEN
          RAISE EXCEPTION 'canonical_reference_bootstrap_summary rollback end-state wrong: % lacks %',
            role_name, priv;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END
$$;

COMMIT;
