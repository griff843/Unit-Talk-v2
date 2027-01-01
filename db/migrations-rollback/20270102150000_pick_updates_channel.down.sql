-- Rollback of 20270102150000_pick_updates_channel: updates go beside the pick's own post again.
-- It refuses while 'pick-updates' is open, because updates would start posting there.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.delivery_kill_switch WHERE target = 'pick-updates' AND NOT killed) THEN
    RAISE EXCEPTION 'close pick-updates first: updates would start posting beside each pick';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.pick_notice_save(
  p_key text, p_kind text, p_pick_id uuid, p_body jsonb, p_expires_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_route record;
  v_fact bigint;
BEGIN
  SELECT * INTO v_route FROM public.pick_notice_route(p_pick_id, p_kind IN ('result', 'correction'));
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.pick_notice_facts (fact_key, kind, pick_id, body, expires_at)
  VALUES (p_key, p_kind, p_pick_id, p_body, p_expires_at)
  ON CONFLICT (fact_key) DO NOTHING
  RETURNING id INTO v_fact;
  IF v_fact IS NULL THEN RETURN false; END IF;
  INSERT INTO public.pick_notices (fact_id, channel_id, controls)
  VALUES (v_fact, v_route.channel_id, v_route.controls || CASE
    WHEN p_kind <> 'line' THEN '{}'::text[]
    WHEN p_key LIKE '%:line:hedge' THEN ARRAY['hedge-updates']
    ELSE ARRAY['line-updates'] END);
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_pick_notice(p_worker text, p_lease_seconds integer)
RETURNS TABLE (id bigint, channel_id text, kind text, body jsonb, attempt integer)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  v_id bigint;
BEGIN
  IF coalesce(btrim(p_worker), '') = '' OR p_lease_seconds IS NULL OR p_lease_seconds < 60 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'claim_pick_notice needs a worker and a lease of at least 60 seconds';
  END IF;
  -- The sender stopped after claiming. Discord may have the message, so a person decides.
  UPDATE public.pick_notices n
     SET status = 'unresolved', error = 'the sender stopped before recording an outcome', changed_at = clock_timestamp()
   WHERE n.status = 'sending' AND n.lease_until < now();
  UPDATE public.pick_notices n
     SET status = 'expired', changed_at = clock_timestamp()
    FROM public.pick_notice_facts f
   WHERE f.id = n.fact_id AND n.status = 'pending'
     AND (f.expires_at <= now()
       -- An update about a pick that has closed since it was saved is no use to anyone.
       OR (f.kind IN ('line', 'availability')
         AND NOT EXISTS (SELECT 1 FROM public.picks k WHERE k.id = f.pick_id AND k.status = 'posted'))
       -- This module was switched off while the result waited, and the direct request has since
       -- sent a newer one. The old result must not follow it.
       OR (f.kind IN ('result', 'correction') AND EXISTS (
         SELECT 1 FROM public.settlement_records was
         JOIN public.settlement_records newer ON newer.pick_id = was.pick_id
          AND newer.status = 'settled' AND newer.created_at > was.created_at
         WHERE was.pick_id = f.pick_id AND f.fact_key = 'settlement:' || was.id::text
           AND NOT EXISTS (
             SELECT 1 FROM public.pick_notice_facts o WHERE o.fact_key = 'settlement:' || newer.id::text))));

  SELECT n.id INTO v_id
  FROM public.pick_notices n
  JOIN public.pick_notice_facts f ON f.id = n.fact_id
  WHERE n.status = 'pending'
    AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= now())
    -- A missing switch row counts as closed. A closed switch leaves the notice waiting.
    AND NOT EXISTS (
      SELECT 1 FROM unnest(n.controls) c
      LEFT JOIN public.delivery_kill_switch s ON s.target = c
      WHERE s.killed IS DISTINCT FROM false)
    -- A correction never overtakes the result it corrects. One that may still be on its way to
    -- Discord holds the correction for ten minutes, far longer than a request can stay in flight.
    -- Not for good: a correction nobody sees is worse than one after an uncertain result.
    AND NOT (f.kind = 'correction' AND EXISTS (
      SELECT 1 FROM public.pick_notice_facts e
      JOIN public.pick_notices x ON x.fact_id = e.id AND x.channel_id = n.channel_id
      WHERE e.pick_id = f.pick_id AND e.id < f.id AND e.kind IN ('result', 'correction')
        AND (x.status IN ('pending', 'sending')
          OR (x.status = 'unresolved' AND x.changed_at > now() - interval '10 minutes'))))
  ORDER BY n.id
  LIMIT 1
  FOR UPDATE OF n SKIP LOCKED;
  IF v_id IS NULL THEN RETURN; END IF;

  RETURN QUERY
  UPDATE public.pick_notices n
     SET status = 'sending', worker = p_worker, attempts = n.attempts + 1,
         lease_until = now() + make_interval(secs => p_lease_seconds), error = NULL, changed_at = clock_timestamp()
    FROM public.pick_notice_facts f
   WHERE n.id = v_id AND f.id = n.fact_id
  RETURNING n.id, n.channel_id, f.kind, f.body, n.attempts;
END;
$$;

DROP FUNCTION public.pick_notice_game_started(jsonb), public.pick_notice_outranked(uuid, text), public.pick_notice_for_members(uuid);
ALTER TABLE public.pick_notice_settings DROP COLUMN updates_channel_id;

COMMIT;
