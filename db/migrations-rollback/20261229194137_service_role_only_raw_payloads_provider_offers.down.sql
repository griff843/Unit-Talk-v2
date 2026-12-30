-- Undo 20261229194137: reopens public access. Run only with owner approval.
-- provider_offers gets SELECT back, not staging's wider earlier grants: no
-- reader needs more, and on staging they allowed public writes through the view.

BEGIN;

CREATE POLICY raw_payloads_insert_service ON public.raw_payloads FOR INSERT WITH CHECK (true);
CREATE POLICY raw_payloads_select ON public.raw_payloads FOR SELECT USING (true);

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('GRANT ALL PRIVILEGES ON TABLE public.raw_payloads TO %I', role_name);
      EXECUTE format('GRANT SELECT ON TABLE public.provider_offers TO %I', role_name);
    END IF;
  END LOOP;
END
$$;

COMMIT;
