-- NO-PRECONDITION-REQUIRED: creates no object; only removes policies and grants, and checks its own end state.
-- Close public access to public.raw_payloads and public.provider_offers.
--
-- raw_payloads: drops the two policies that applied to every role with condition
-- true, and removes anon/authenticated grants. Row security stays on. Remaining
-- users (service_role, warehouse_reader, postgres) all bypass row security.
--
-- provider_offers: removes anon/authenticated grants only. security_invoker is
-- deliberately NOT set: shadow_parity_reader may read this view but not the
-- table under it, so setting it would break the shadow scoring check.
-- service_role, warehouse_reader and shadow_parity_reader grants are untouched.
--
-- Undo: db/migrations-rollback/20261229210500_service_role_only_raw_payloads_provider_offers.down.sql

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.raw_payloads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS raw_payloads_select ON public.raw_payloads;
DROP POLICY IF EXISTS raw_payloads_insert_service ON public.raw_payloads;

REVOKE ALL PRIVILEGES ON TABLE public.raw_payloads FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE public.provider_offers FROM PUBLIC;

DO $$
DECLARE
  role_name text;
  rel text;
  priv text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      FOREACH rel IN ARRAY ARRAY['public.raw_payloads', 'public.provider_offers'] LOOP
        EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %s FROM %I', rel, role_name);
        FOREACH priv IN ARRAY ARRAY[ -- lint-override: truncate (privilege name, not a TRUNCATE statement)
          'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
        ] LOOP
          IF has_table_privilege(role_name, rel, priv) THEN
            RAISE EXCEPTION '% still has % on %', role_name, priv, rel;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'public.raw_payloads'::regclass) THEN
    RAISE EXCEPTION 'raw_payloads still has a row security policy';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role')
     AND NOT (has_table_privilege('service_role', 'public.raw_payloads', 'SELECT')
              AND has_table_privilege('service_role', 'public.raw_payloads', 'INSERT')
              AND has_table_privilege('service_role', 'public.provider_offers', 'SELECT')) THEN
    RAISE EXCEPTION 'service_role lost access the application needs';
  END IF;
END
$$;

COMMIT;
