-- DELIBERATE REGRESSION (never merged, WORK-2026120704 evidence).
-- Drops the picks lifecycle FSM guard. The migration itself applies cleanly on an
-- empty and on a populated database; only the live proof suites can catch it.
drop trigger if exists picks_fsm_guard on public.picks;
