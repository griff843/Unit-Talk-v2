-- Takes the scheduled removal away. Days it has removed keep their receipts, plans and proofs, which belong
-- to the older path, so restore-day still brings them back.

begin;

drop function public.warehouse_retention_execute_scheduled_day(uuid, text, timestamptz, text, text);

-- The role stays, able to do nothing here: another database of the same cluster may use it.
revoke all privileges on schema public from warehouse_retention_scheduled_executor;

commit;
