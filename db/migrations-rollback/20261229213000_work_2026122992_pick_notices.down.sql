-- Rollback for 20261229213000_work_2026122992_pick_notices.sql
--
-- Refuses while a message is waiting or its outcome is unknown, because dropping the tables
-- would lose it. To stop sending without a rollback, close the 'pick-updates' switch. To hand
-- results back to the direct request, set pick_notice_settings.owns_results to false.
BEGIN;
DO $$
BEGIN
  IF obj_description(to_regclass('public.pick_notice_facts'), 'pg_class') IS NULL
     OR obj_description(to_regclass('public.pick_notice_facts'), 'pg_class') NOT LIKE 'WORK-2026122992:%' THEN
    RAISE EXCEPTION 'public.pick_notice_facts was not created by WORK-2026122992; refusing to drop it';
  END IF;
END;
$$;

-- Wait for open settlements and senders, and hold new ones back, before looking for unsent work.
LOCK TABLE public.settlement_records, public.pick_notice_settings, public.pick_notice_facts, public.pick_notices IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.pick_notices WHERE status IN ('pending', 'sending', 'unresolved')) THEN
    RAISE EXCEPTION 'unsent pick notices remain; send or close them first';
  END IF;
END;
$$;

DROP TRIGGER pick_notice_on_settlement ON public.settlement_records;
DROP FUNCTION public.pick_notice_on_settlement();
DROP FUNCTION public.finish_pick_notice(bigint, text, integer, text, text, text, integer);
DROP FUNCTION public.claim_pick_notice(text, integer);
DROP FUNCTION public.pick_notice_owns_settlement(uuid);
DROP FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz);
DROP FUNCTION public.pick_notice_save(text, text, uuid, jsonb, timestamptz);
DROP FUNCTION public.pick_notice_route(uuid, boolean);
DROP TABLE public.pick_notices;
DROP TABLE public.pick_notice_facts;
DROP TABLE public.pick_notice_settings;
COMMIT;
