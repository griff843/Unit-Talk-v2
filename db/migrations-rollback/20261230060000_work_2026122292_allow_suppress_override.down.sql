-- Rollback for WORK-2026122292. Restores the baseline override list, without 'suppress'.
-- It refuses while any 'suppress' history exists and leaves the wider constraint in place:
-- history is never deleted or rewritten to make a rollback fit.

BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pick_promotion_history IN ACCESS EXCLUSIVE MODE;

DO $history$
BEGIN
  IF EXISTS (SELECT 1 FROM public.pick_promotion_history WHERE override_action = 'suppress') THEN
    RAISE EXCEPTION USING ERRCODE = '55000',
      MESSAGE = 'pick_promotion_history holds suppress overrides; refusing to restore a constraint that forbids them.';
  END IF;
END
$history$;

ALTER TABLE public.pick_promotion_history
  DROP CONSTRAINT pick_promotion_history_override_action_check;

ALTER TABLE public.pick_promotion_history
  ADD CONSTRAINT pick_promotion_history_override_action_check CHECK (
    override_action IS NULL
    OR override_action = ANY (ARRAY[
      'force_promote'::text,
      'suppress_from_best_bets'::text,
      'suppress_from_trader_insights'::text
    ])
  );

COMMIT;
