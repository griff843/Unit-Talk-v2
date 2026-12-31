-- Parlays: one row in public.picks for the ticket, and its legs in public.pick_legs.
--
-- The ticket is what is posted, settled and counted, once. Its odds are the combined price and
-- its stake is for the whole ticket. A leg never has a result of its own in this table: grading
-- reads every leg again on each pass and saves the outcomes on the ticket's settlement.
--
-- Nothing changes for single picks. Code that knows nothing about parlays keeps working, and no
-- existing row is touched.
--
-- FAIL-CLOSED-PRECONDITION: public.pick_legs
DO $$
BEGIN
  IF to_regclass('public.pick_legs') IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42P07',
      MESSAGE = 'public.pick_legs already exists; this migration refuses to apply over a relation it did not create.';
  END IF;
END;
$$;

CREATE TABLE public.pick_legs (
  id uuid PRIMARY KEY,
  pick_id uuid NOT NULL REFERENCES public.picks (id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 12),
  market text NOT NULL CHECK (btrim(market) <> ''),
  selection text NOT NULL CHECK (btrim(selection) <> ''),
  line numeric(10,2),
  odds integer NOT NULL CHECK (abs(odds) >= 100),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pick_id, position)
);
ALTER TABLE public.pick_legs ENABLE ROW LEVEL SECURITY;

-- Saves the ticket through the same function as a single pick, and its legs, in one transaction.
CREATE FUNCTION public.process_parlay_submission_atomic(
  p_submission jsonb, p_event jsonb, p_pick jsonb, p_idempotency_key text, p_lifecycle_event jsonb, p_legs jsonb
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public
AS $$
DECLARE
  v_result jsonb;
  v_legs integer;
BEGIN
  IF jsonb_typeof(p_legs) IS DISTINCT FROM 'array' OR jsonb_array_length(p_legs) NOT BETWEEN 2 AND 12 THEN
    RAISE EXCEPTION 'a parlay needs 2 to 12 legs' USING ERRCODE = '22023';
  END IF;

  v_result := public.process_submission_atomic(p_submission, p_event, p_pick, p_idempotency_key, p_lifecycle_event);
  IF v_result -> 'pick' ->> 'id' IS DISTINCT FROM p_pick ->> 'id' THEN
    -- The same ticket was saved by another request. Undo this one; the caller reads that pick.
    RAISE EXCEPTION 'this parlay is already saved' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.pick_legs (id, pick_id, position, market, selection, line, odds, metadata)
  SELECT (leg ->> 'id')::uuid, (p_pick ->> 'id')::uuid, n, leg ->> 'market', leg ->> 'selection',
         (leg ->> 'line')::numeric(10,2), (leg ->> 'odds')::integer, coalesce(leg -> 'metadata', '{}'::jsonb)
  FROM jsonb_array_elements(p_legs) WITH ORDINALITY AS legs (leg, n);
  GET DIAGNOSTICS v_legs = ROW_COUNT;

  RETURN v_result || jsonb_build_object('legs', v_legs);
END;
$$;

-- A parlay with a pushed or void leg pays the price of the legs that are left. The settlement
-- says so in settledOdds, and the result message must show that price. A win whose price is
-- corrected is a correction too. The message also lists the legs. Nothing else differs from
-- 20261229213000.
CREATE OR REPLACE FUNCTION public.pick_notice_on_settlement()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_pick public.picks;
  v_result text := CASE NEW.result WHEN 'cancelled' THEN 'void' ELSE NEW.result END;
  v_was text;
  v_odds integer;
  v_was_odds integer;
  v_at timestamptz;
  v_direct record;
  v_parlay boolean;
BEGIN
  IF NEW.status <> 'settled'
     OR NOT EXISTS (SELECT 1 FROM public.pick_notice_settings WHERE owns_results) THEN
    RETURN NEW;
  END IF;
  -- Two corrections saved at once take turns, so the second sees what the first announced.
  PERFORM pg_advisory_xact_lock(hashtextextended('pick-notice:' || NEW.pick_id::text, 0));

  SELECT * INTO v_pick FROM public.picks WHERE id = NEW.pick_id;
  v_parlay := v_pick.metadata ->> 'ticketType' = 'parlay';
  v_odds := coalesce((NEW.payload ->> 'settledOdds')::integer, v_pick.odds);

  SELECT f.body ->> 'result', (f.body ->> 'odds')::integer, s.created_at INTO v_was, v_was_odds, v_at
  FROM public.pick_notice_facts f
  LEFT JOIN public.settlement_records s ON f.fact_key = 'settlement:' || s.id::text AND s.pick_id = f.pick_id
  WHERE f.pick_id = NEW.pick_id AND f.kind IN ('result', 'correction')
  ORDER BY f.id DESC LIMIT 1;
  -- A result settled while this module was off went out by the direct request. If one is newer than
  -- the last fact, it is what members saw last. Two corrections can name the same original, so
  -- corrects_id does not say which came last; it only breaks a tie within one transaction.
  SELECT CASE s.result WHEN 'cancelled' THEN 'void' ELSE s.result END AS result,
         coalesce((s.payload ->> 'settledOdds')::integer, v_pick.odds) AS odds
  INTO v_direct
  FROM public.settlement_records s
  WHERE s.pick_id = NEW.pick_id AND s.id <> NEW.id AND s.status = 'settled'
    AND s.created_at > coalesce(v_at, '-infinity')
    AND NOT EXISTS (SELECT 1 FROM public.pick_notice_facts f WHERE f.fact_key = 'settlement:' || s.id::text)
  ORDER BY s.created_at DESC, (s.id IS NOT DISTINCT FROM NEW.corrects_id) DESC
  LIMIT 1;
  IF FOUND THEN
    v_was := v_direct.result;
    v_was_odds := v_direct.odds;
  END IF;
  -- Only a win is paid at its price.
  IF v_was = v_result AND (v_result <> 'win' OR v_was_odds IS NOT DISTINCT FROM v_odds) THEN
    -- Nothing new to say, and the direct request must not say it either.
    INSERT INTO public.pick_notice_facts (fact_key, kind, pick_id, body)
    VALUES ('settlement:' || NEW.id::text, 'repeat', NEW.pick_id, '{}');
    RETURN NEW;
  END IF;

  PERFORM public.pick_notice_save(
    'settlement:' || NEW.id::text,
    CASE WHEN v_was IS NULL THEN 'result' ELSE 'correction' END,
    NEW.pick_id,
    jsonb_strip_nulls(jsonb_build_object(
      'result', v_result, 'was', v_was, 'wasOdds', CASE WHEN v_was = v_result THEN v_was_odds END,
      'market', v_pick.market, 'selection', v_pick.selection,
      'odds', v_odds, 'stakeUnits', v_pick.stake_units,
      'legs', CASE WHEN v_parlay THEN v_pick.metadata -> 'legs' END,
      -- Empty for a result a person entered, which names no outcome for each leg.
      'legOutcomes', CASE WHEN v_parlay
        THEN jsonb_path_query_array(NEW.payload, '$.gradingContext.legs[*].outcome') END,
      'capper', coalesce(v_pick.metadata ->> 'capper', v_pick.metadata ->> 'submittedBy'))),
    NULL);
  RETURN NEW;
END;
$$;

REVOKE ALL ON public.pick_legs FROM PUBLIC;
REVOKE ALL ON FUNCTION public.process_parlay_submission_atomic(jsonb, jsonb, jsonb, text, jsonb, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON public.pick_legs FROM %I', v_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.process_parlay_submission_atomic(jsonb, jsonb, jsonb, text, jsonb, jsonb) FROM %I', v_role);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    -- Legs are never edited after the ticket is saved.
    GRANT SELECT, INSERT ON public.pick_legs TO service_role;
    GRANT EXECUTE ON FUNCTION public.process_parlay_submission_atomic(jsonb, jsonb, jsonb, text, jsonb, jsonb) TO service_role;
  END IF;
END;
$$;
