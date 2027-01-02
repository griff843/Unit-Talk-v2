-- Rollback for 20270103120000_member_first_weeks.sql
--
-- Removes who joined and who said yes. To stop sending without a rollback, close the
-- 'member-reminders' and 'member-day-five' switches.
BEGIN;
DO $$
BEGIN
  IF coalesce(obj_description(to_regclass('public.member_weeks_people'), 'pg_class'), '') NOT LIKE 'member-weeks:%' THEN
    RAISE EXCEPTION 'public.member_weeks_people was not created by 20270103120000; refusing to drop it';
  END IF;
END;
$$;
DROP FUNCTION public.member_weeks_permission(text, text, text);
DROP FUNCTION public.member_weeks_answer(bigint, text);
DROP FUNCTION public.member_weeks_finish(bigint, text, integer, text, text, text, integer);
DROP FUNCTION public.member_weeks_claim(text, integer);
DROP FUNCTION public.member_weeks_read(jsonb);
DROP FUNCTION public.member_weeks_open(text);
DROP FUNCTION public.member_weeks_one_pm(timestamptz, integer);
DROP TABLE public.member_weeks_messages;
DROP TABLE public.member_weeks_people;
DROP TABLE public.member_weeks_settings;
COMMIT;
