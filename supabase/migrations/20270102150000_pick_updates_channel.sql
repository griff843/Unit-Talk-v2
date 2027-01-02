-- Updates on an official pick (line, hedge, player) go to one channel for alerts, not to the pick's own post.
-- Results and corrections stay where the pick was posted.
--
-- The channel is a setting: pick_notice_settings.updates_channel_id. It starts as alerts-feed.
-- Changing it moves updates saved from then on. Every switch an update needed before, it still needs.
--
-- It also keeps two promises at the last moment: no update goes out once the game has started, even
-- if the start moved after the update was saved, and "the line moved" never follows an update on the
-- same pick that said more.
--
-- Nothing here opens a switch. Updates saved before this keep the channel they were saved with and
-- expire within 15 minutes.
-- FAIL-CLOSED-PRECONDITION: public.pick_notice_game_started(jsonb)
BEGIN;

DO $precondition$
BEGIN
  IF to_regprocedure('public.pick_notice_game_started(jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42723', MESSAGE = 'public.pick_notice_game_started(jsonb) already exists';
  END IF;
END;
$precondition$;

ALTER TABLE public.pick_notice_settings
  ADD COLUMN updates_channel_id text NOT NULL DEFAULT '1418224476004290620' CHECK (updates_channel_id ~ '^[0-9]+$');
COMMENT ON COLUMN public.pick_notice_settings.updates_channel_id IS 'Discord channel for line, hedge and player updates on published picks.';

-- True when the saved game is known and its current start has passed. An update that names no game
-- relies on its expiry, which is never later than the start known when it was saved.
CREATE FUNCTION public.pick_notice_game_started(p_body jsonb)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.events e
    WHERE e.external_id = p_body #>> '{details,eventId}'
      -- A start that can't be read as a time must not stop every other update.
      AND CASE WHEN e.metadata ->> 'starts_at' ~ '^\d{4}-\d{2}-\d{2}T' AND pg_input_is_valid(e.metadata ->> 'starts_at', 'timestamptz')
               THEN (e.metadata ->> 'starts_at')::timestamptz <= now() ELSE false END);
$$;

-- "The line moved" says less than books moving together, and both say less than too late, turned,
-- past the limit or a hedge. True when this update is one of the first two and a stronger one exists
-- for the pick. A hedge has a switch of its own, so it counts only if members saw it or are about to.
CREATE FUNCTION public.pick_notice_outranked(p_pick_id uuid, p_key text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  SELECT p_key ~ ':line:(moved|steam)-' AND EXISTS (
    SELECT 1 FROM public.pick_notice_facts f
    JOIN public.pick_notices n ON n.fact_id = f.id
    WHERE f.pick_id = p_pick_id AND f.kind = 'line'
      AND (f.fact_key ~ ':line:(better|worse|past-limit)$'
        OR (f.fact_key ~ ':line:steam-' AND p_key ~ ':line:moved-')
        OR (f.fact_key LIKE '%:line:hedge' AND (n.status IN ('sending', 'sent', 'unresolved')
          OR (n.status = 'pending' AND NOT EXISTS (
            SELECT 1 FROM unnest(n.controls) c
            LEFT JOIN public.delivery_kill_switch k ON k.target = c
            WHERE k.killed IS DISTINCT FROM false))))));
$$;

-- May every member who reads the alerts channel see this pick? Only when its latest sent post, the
-- one the route reads, went to official-picks and nothing marks it private. A staff-only test is also
-- queued as official-picks, so the marks decide. Same rule as isMemberVisibleDeliveryAudience: an old
-- pick without marks is for members; an unknown, malformed or disagreeing mark is not.
CREATE FUNCTION public.pick_notice_for_members(p_pick_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  SELECT coalesce((
      SELECT o.target = 'discord:official-picks' FROM public.distribution_outbox o
      WHERE o.pick_id = p_pick_id AND o.status = 'sent' AND o.target LIKE 'discord:%'
        AND coalesce(o.idempotency_key, '') NOT LIKE 'recap:%'
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1), false)
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT k.metadata, b.name FROM public.picks k
        CROSS JOIN (VALUES ('deliveryAuthorization'), ('deliveryDestination')) b(name)
        WHERE k.id = p_pick_id
        UNION ALL
        SELECT o.payload, 'deliveryDestination' FROM public.distribution_outbox o WHERE o.pick_id = p_pick_id
      ) pin(doc, block)
      WHERE NOT CASE
        WHEN doc IS NULL OR jsonb_typeof(doc) = 'null' THEN true
        WHEN jsonb_typeof(doc) <> 'object' THEN false
        WHEN NOT doc ? block THEN true
        WHEN jsonb_typeof(doc -> block) <> 'object' THEN false
        WHEN NOT (doc -> block) ? 'audience' THEN true
        ELSE doc -> block -> 'audience' = '"members"'::jsonb END);
$$;
REVOKE ALL ON FUNCTION public.pick_notice_game_started(jsonb), public.pick_notice_outranked(uuid, text), public.pick_notice_for_members(uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.pick_notice_game_started(jsonb), public.pick_notice_outranked(uuid, text), public.pick_notice_for_members(uuid) FROM %I', v_role);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.pick_notice_game_started(jsonb), public.pick_notice_outranked(uuid, text), public.pick_notice_for_members(uuid) TO service_role;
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
  v_channel text;
BEGIN
  SELECT * INTO v_route FROM public.pick_notice_route(p_pick_id, p_kind IN ('result', 'correction'));
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_kind IN ('line', 'availability') THEN
    IF public.pick_notice_outranked(p_pick_id, p_key) THEN RETURN false; END IF;
    IF public.pick_notice_for_members(p_pick_id) THEN
      SELECT s.updates_channel_id INTO STRICT v_channel FROM public.pick_notice_settings s;
    END IF;
  END IF;
  INSERT INTO public.pick_notice_facts (fact_key, kind, pick_id, body, expires_at)
  VALUES (p_key, p_kind, p_pick_id, p_body, p_expires_at)
  ON CONFLICT (fact_key) DO NOTHING
  RETURNING id INTO v_fact;
  IF v_fact IS NULL THEN RETURN false; END IF;
  INSERT INTO public.pick_notices (fact_id, channel_id, controls)
  VALUES (v_fact, coalesce(v_channel, v_route.channel_id), v_route.controls || CASE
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
       -- A start can be moved earlier after the update was saved.
       OR (f.kind IN ('line', 'availability') AND public.pick_notice_game_started(f.body))
       -- A stronger update on the same pick was saved while this one waited.
       OR (f.kind = 'line' AND public.pick_notice_outranked(f.pick_id, f.fact_key))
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

COMMIT;
