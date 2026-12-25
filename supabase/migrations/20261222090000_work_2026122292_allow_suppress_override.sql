-- WORK-2026122292: let pick_promotion_history record the canonical override action 'suppress'.
--
-- The API writes the action names in packages/contracts promotionOverrideActions. The baseline
-- constraint lists 'force_promote' and two older target-specific words, but not 'suppress', so
-- every Suppress is rejected here after the pick itself was already changed.
--
-- One constraint is replaced by the same list plus 'suppress'. No row, column, index, policy,
-- grant or other constraint changes, and every row the old list allowed still passes.
--
-- It refuses to run unless the live constraint is exactly the baseline one, so an action that was
-- allowed out of band is never silently dropped. It runs in one transaction with a short lock
-- wait: on a busy table it fails cleanly and leaves the old constraint in place.
--
-- Production apply is a separate owner authorization.

BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pick_promotion_history IN ACCESS EXCLUSIVE MODE;

DO $precondition$
DECLARE
  live text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO live
  FROM pg_constraint
  WHERE conrelid = 'public.pick_promotion_history'::regclass
    AND conname = 'pick_promotion_history_override_action_check';

  IF live IS DISTINCT FROM $def$CHECK (((override_action IS NULL) OR (override_action = ANY (ARRAY['force_promote'::text, 'suppress_from_best_bets'::text, 'suppress_from_trader_insights'::text]))))$def$ THEN
    RAISE EXCEPTION USING ERRCODE = '55000',
      MESSAGE = format('pick_promotion_history_override_action_check is not the expected baseline; refusing to replace it. Found: %s', coalesce(live, 'none'));
  END IF;
END
$precondition$;

ALTER TABLE public.pick_promotion_history
  DROP CONSTRAINT pick_promotion_history_override_action_check;

ALTER TABLE public.pick_promotion_history
  ADD CONSTRAINT pick_promotion_history_override_action_check CHECK (
    override_action IS NULL
    OR override_action = ANY (ARRAY[
      'force_promote'::text,
      'suppress_from_best_bets'::text,
      'suppress_from_trader_insights'::text,
      'suppress'::text
    ])
  );

COMMIT;
