-- Rollback of 20261231170000_parlay_tickets: removes parlay legs and puts the result message function back.
-- It refuses while a parlay is saved: without its legs the ticket could not be graded.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.pick_legs) THEN
    RAISE EXCEPTION 'public.pick_legs has saved parlays; settle or export them before removing it';
  END IF;
END;
$$;

DROP FUNCTION public.process_parlay_submission_atomic(jsonb, jsonb, jsonb, text, jsonb, jsonb);
DROP TABLE public.pick_legs;

CREATE OR REPLACE FUNCTION public.pick_notice_on_settlement()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_pick public.picks;
  v_result text := CASE NEW.result WHEN 'cancelled' THEN 'void' ELSE NEW.result END;
  v_was text;
  v_at timestamptz;
BEGIN
  IF NEW.status <> 'settled'
     OR NOT EXISTS (SELECT 1 FROM public.pick_notice_settings WHERE owns_results) THEN
    RETURN NEW;
  END IF;
  -- Two corrections saved at once take turns, so the second sees what the first announced.
  PERFORM pg_advisory_xact_lock(hashtextextended('pick-notice:' || NEW.pick_id::text, 0));

  SELECT f.body ->> 'result', s.created_at INTO v_was, v_at
  FROM public.pick_notice_facts f
  LEFT JOIN public.settlement_records s ON f.fact_key = 'settlement:' || s.id::text AND s.pick_id = f.pick_id
  WHERE f.pick_id = NEW.pick_id AND f.kind IN ('result', 'correction')
  ORDER BY f.id DESC LIMIT 1;
  -- A result settled while this module was off went out by the direct request. If one is newer than
  -- the last fact, it is what members saw last. Two corrections can name the same original, so
  -- corrects_id does not say which came last; it only breaks a tie within one transaction.
  SELECT coalesce((
    SELECT CASE s.result WHEN 'cancelled' THEN 'void' ELSE s.result END
    FROM public.settlement_records s
    WHERE s.pick_id = NEW.pick_id AND s.id <> NEW.id AND s.status = 'settled'
      AND s.created_at > coalesce(v_at, '-infinity')
      AND NOT EXISTS (SELECT 1 FROM public.pick_notice_facts f WHERE f.fact_key = 'settlement:' || s.id::text)
    ORDER BY s.created_at DESC, (s.id IS NOT DISTINCT FROM NEW.corrects_id) DESC
    LIMIT 1), v_was) INTO v_was;
  IF v_was = v_result THEN
    -- Nothing new to say, and the direct request must not say it either.
    INSERT INTO public.pick_notice_facts (fact_key, kind, pick_id, body)
    VALUES ('settlement:' || NEW.id::text, 'repeat', NEW.pick_id, '{}');
    RETURN NEW;
  END IF;

  SELECT * INTO v_pick FROM public.picks WHERE id = NEW.pick_id;
  PERFORM public.pick_notice_save(
    'settlement:' || NEW.id::text,
    CASE WHEN v_was IS NULL THEN 'result' ELSE 'correction' END,
    NEW.pick_id,
    jsonb_strip_nulls(jsonb_build_object(
      'result', v_result, 'was', v_was, 'market', v_pick.market, 'selection', v_pick.selection,
      'odds', v_pick.odds, 'stakeUnits', v_pick.stake_units,
      'capper', coalesce(v_pick.metadata ->> 'capper', v_pick.metadata ->> 'submittedBy'))),
    NULL);
  RETURN NEW;
END;
$$;

COMMIT;
