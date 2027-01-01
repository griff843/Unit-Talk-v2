-- Rollback for 20270101120000_personal_pick_alerts.sql
--
-- Removes who followed what. To stop sending without a rollback, close the 'personal-alerts' switch.
BEGIN;
DO $$
BEGIN
  IF coalesce(obj_description(to_regclass('public.pick_follows'), 'pg_class'), '') NOT LIKE 'personal-alerts:%' THEN
    RAISE EXCEPTION 'public.pick_follows was not created by 20270101120000; refusing to drop it';
  END IF;
END;
$$;
DROP FUNCTION public.finish_personal_notice(bigint, text, integer, text, text, text, integer);
DROP FUNCTION public.claim_personal_notice(text, integer);
DROP FUNCTION public.stop_pick_follows(text, uuid, text);
DROP FUNCTION public.follow_pick(text, uuid, text);
DROP TABLE public.personal_notices;
DROP TABLE public.pick_follows;
COMMIT;
