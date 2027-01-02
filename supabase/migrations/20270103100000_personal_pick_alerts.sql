-- "I'm on this": a member taps a button under a published pick and the bot messages them
-- privately about that pick only. Off until the 'personal-alerts' switch row exists and is open.
--
-- pick_follows      which member asked to hear about which pick
-- personal_notices  one private message to one member about one event, and how that went
--
-- It only reads picks, settlements and channel updates. Nothing here runs inside a settlement.
-- An alert about an open pick is made only after the same update was sent in its channel, whichever
-- channel that is, so a member is never told privately what the channel was not told. A result comes from the
-- settlement itself: the channel shows it as a mark on the pick, which is saved nowhere, and results
-- are free for everyone. A pick that only staff may see is never followed and never messaged about.
--
-- FAIL-CLOSED-PRECONDITION: public.pick_follows, public.personal_notices
DO $$
BEGIN
  IF to_regclass('public.pick_follows') IS NOT NULL OR to_regclass('public.personal_notices') IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42P07',
      MESSAGE = 'a personal alert table already exists; refusing to apply over a relation this migration did not create.';
  END IF;
END;
$$;

CREATE TABLE public.pick_follows (
  discord_id text NOT NULL CHECK (discord_id ~ '^[0-9]{17,20}$'),
  pick_id uuid NOT NULL,
  -- The private channel the bot opened when the member tapped, so sending never opens a new one.
  channel_id text NOT NULL CHECK (channel_id ~ '^[0-9]{17,20}$'),
  followed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  stopped_at timestamptz,
  stop_reason text CHECK (stop_reason IN ('member', 'blocked', 'no-access')),
  PRIMARY KEY (discord_id, pick_id),
  CHECK ((stopped_at IS NULL) = (stop_reason IS NULL))
);
CREATE INDEX pick_follows_pick_idx ON public.pick_follows (pick_id) WHERE stopped_at IS NULL;

CREATE TABLE public.personal_notices (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The channel update's fact_key, or 'settlement:' and the settlement's id.
  source_key text NOT NULL,
  discord_id text NOT NULL,
  pick_id uuid NOT NULL,
  kind text NOT NULL,
  body jsonb NOT NULL,
  expires_at timestamptz,
  -- Every one of these delivery_kill_switch rows must exist and be open.
  controls text[] NOT NULL CHECK (cardinality(controls) > 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'refused', 'unresolved', 'expired', 'stopped')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  worker text,
  lease_until timestamptz,
  message_id text,
  error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (source_key, discord_id),
  FOREIGN KEY (discord_id, pick_id) REFERENCES public.pick_follows (discord_id, pick_id) ON DELETE CASCADE
);
CREATE INDEX personal_notices_waiting_idx ON public.personal_notices (id) WHERE status IN ('pending', 'sending');
CREATE INDEX personal_notices_member_idx ON public.personal_notices (discord_id, pick_id);

ALTER TABLE public.pick_follows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.personal_notices ENABLE ROW LEVEL SECURITY;

-- on: newly following. already: was following. closed: the pick is settled or withdrawn.
-- unavailable: off, or a pick not every member may see (Track Only, held, staff-only, unknown).
CREATE FUNCTION public.follow_pick(p_discord_id text, p_pick_id uuid, p_channel_id text)
RETURNS TABLE (state text, selection text, odds numeric)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  v_pick public.picks;
  v_state text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.delivery_kill_switch s WHERE s.target = 'personal-alerts' AND s.killed = false)
     OR NOT EXISTS (SELECT 1 FROM public.pick_notice_route(p_pick_id, false))
     OR NOT public.pick_notice_for_members(p_pick_id) THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::text, NULL::numeric; RETURN;
  END IF;
  -- Waits for a settlement in progress, so nobody starts following a pick that just closed.
  SELECT * INTO v_pick FROM public.picks k WHERE k.id = p_pick_id FOR SHARE;
  IF v_pick.status IS DISTINCT FROM 'posted' THEN
    RETURN QUERY SELECT 'closed'::text, v_pick.selection, v_pick.odds::numeric; RETURN;
  END IF;
  INSERT INTO public.pick_follows AS f (discord_id, pick_id, channel_id)
  VALUES (p_discord_id, p_pick_id, p_channel_id)
  ON CONFLICT (discord_id, pick_id) DO UPDATE
    SET channel_id = excluded.channel_id, followed_at = clock_timestamp(), stopped_at = NULL, stop_reason = NULL
    WHERE f.stopped_at IS NOT NULL
  RETURNING 'on' INTO v_state;
  RETURN QUERY SELECT coalesce(v_state, 'already'), v_pick.selection, v_pick.odds::numeric;
END;
$$;

-- Stops one pick, or every pick when p_pick_id is null. Always allowed, whatever the switches say.
CREATE FUNCTION public.stop_pick_follows(p_discord_id text, p_pick_id uuid, p_reason text)
RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.pick_follows
     SET stopped_at = clock_timestamp(), stop_reason = p_reason
   WHERE discord_id = p_discord_id AND stopped_at IS NULL AND (p_pick_id IS NULL OR pick_id = p_pick_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Makes the private messages that are due, then takes one and marks it as being sent.
CREATE FUNCTION public.claim_personal_notice(p_worker text, p_lease_seconds integer)
RETURNS TABLE (id bigint, discord_id text, channel_id text, pick_id uuid, kind text, body jsonb, attempt integer, expires_at timestamptz)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  v_id bigint;
BEGIN
  IF coalesce(btrim(p_worker), '') = '' OR p_lease_seconds IS NULL OR p_lease_seconds < 60 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'claim_personal_notice needs a worker and a lease of at least 60 seconds';
  END IF;

  -- Only what the channel was told after the member tapped. Older than a day is history, not an alert.
  INSERT INTO public.personal_notices (source_key, discord_id, pick_id, kind, body, expires_at, controls)
  SELECT f.fact_key, w.discord_id, w.pick_id, f.kind, f.body, f.expires_at, ARRAY['personal-alerts'] || n.controls
  FROM public.pick_notices n
  JOIN public.pick_notice_facts f ON f.id = n.fact_id
  JOIN public.pick_follows w ON w.pick_id = f.pick_id AND w.stopped_at IS NULL AND n.changed_at > w.followed_at
  WHERE n.status = 'sent' AND f.recorded_at > now() - interval '1 day'
    AND f.kind NOT IN ('result', 'correction', 'repeat')
  ORDER BY f.id, w.followed_at
  ON CONFLICT (source_key, discord_id) DO NOTHING;

  -- A result that was replaced before it went out is dropped. The member only needs the right one.
  UPDATE public.personal_notices p
     SET status = 'expired', changed_at = clock_timestamp()
    FROM public.settlement_records was
   WHERE p.status = 'pending' AND p.kind IN ('result', 'correction')
     AND p.source_key = 'settlement:' || was.id::text
     AND EXISTS (
       SELECT 1 FROM public.settlement_records newer
       WHERE newer.pick_id = was.pick_id AND newer.status = 'settled' AND newer.created_at > was.created_at);

  -- The newest settlement, unless this member was already told the same. It is a correction only for
  -- a member who was told something else. The body is the one pick_notice_on_settlement saves.
  INSERT INTO public.personal_notices (source_key, discord_id, pick_id, kind, body, controls)
  SELECT 'settlement:' || s.id::text, w.discord_id, w.pick_id,
    CASE WHEN told.result IS NULL THEN 'result' ELSE 'correction' END,
    jsonb_strip_nulls(jsonb_build_object(
      'result', now_.result, 'was', told.result, 'wasOdds', CASE WHEN told.result = now_.result THEN told.odds END,
      'market', k.market, 'selection', k.selection, 'odds', now_.odds, 'stakeUnits', k.stake_units,
      'legs', CASE WHEN now_.parlay THEN k.metadata -> 'legs' END,
      'legOutcomes', CASE WHEN now_.parlay THEN jsonb_path_query_array(s.payload, '$.gradingContext.legs[*].outcome') END,
      'capper', coalesce(k.metadata ->> 'capper', k.metadata ->> 'submittedBy'))),
    -- 'pick-updates' guards messages in the channel. The mark on the pick does not use it either.
    ARRAY['personal-alerts'] || array_remove(route.controls, 'pick-updates')
  FROM public.pick_follows w
  JOIN public.picks k ON k.id = w.pick_id
  CROSS JOIN LATERAL (
    SELECT r.* FROM public.settlement_records r
    WHERE r.pick_id = w.pick_id AND r.status = 'settled'
    ORDER BY r.created_at DESC, r.id DESC LIMIT 1) s
  CROSS JOIN LATERAL (
    SELECT CASE s.result WHEN 'cancelled' THEN 'void' ELSE s.result END AS result,
      coalesce((s.payload ->> 'settledOdds')::integer, k.odds) AS odds,
      coalesce(k.metadata ->> 'ticketType' = 'parlay', false) AS parlay) now_
  LEFT JOIN LATERAL (
    SELECT p.body ->> 'result' AS result, (p.body ->> 'odds')::integer AS odds
    FROM public.personal_notices p
    WHERE p.discord_id = w.discord_id AND p.pick_id = w.pick_id
      AND p.kind IN ('result', 'correction') AND p.status IN ('sent', 'unresolved')
    ORDER BY p.id DESC LIMIT 1) told ON true
  CROSS JOIN LATERAL public.pick_notice_route(w.pick_id, true) route
  WHERE w.stopped_at IS NULL AND s.created_at > now() - interval '1 day'
    -- Only a win is paid at its price.
    AND (told.result IS DISTINCT FROM now_.result OR (now_.result = 'win' AND told.odds IS DISTINCT FROM now_.odds))
    -- One on its way right now decides what the member was told, so wait for it.
    AND NOT EXISTS (
      SELECT 1 FROM public.personal_notices p
      WHERE p.discord_id = w.discord_id AND p.pick_id = w.pick_id
        AND p.kind IN ('result', 'correction') AND p.status IN ('pending', 'sending'))
  ORDER BY s.created_at, w.followed_at
  ON CONFLICT (source_key, discord_id) DO NOTHING;

  -- The sender stopped after claiming. Discord may have the message, so it is not sent again.
  UPDATE public.personal_notices p
     SET status = 'unresolved', error = 'the sender stopped before recording an outcome', changed_at = clock_timestamp()
   WHERE p.status = 'sending' AND p.lease_until < now();
  UPDATE public.personal_notices p
     SET status = 'stopped', changed_at = clock_timestamp()
    FROM public.pick_follows w
   WHERE p.status = 'pending' AND w.discord_id = p.discord_id AND w.pick_id = p.pick_id AND w.stopped_at IS NOT NULL;
  UPDATE public.personal_notices p
     SET status = 'expired', changed_at = clock_timestamp()
   WHERE p.status = 'pending'
     AND (p.expires_at <= now()
       OR p.created_at <= now() - interval '1 day'
       -- Asked again here, because a pick can be marked staff-only after a member tapped.
       OR NOT public.pick_notice_for_members(p.pick_id)
       -- Anything but a result is about an open pick, whatever kinds are added later.
       OR (p.kind NOT IN ('result', 'correction')
         AND (public.pick_notice_game_started(p.body)
           OR NOT EXISTS (SELECT 1 FROM public.picks k WHERE k.id = p.pick_id AND k.status = 'posted'))));

  SELECT p.id INTO v_id
  FROM public.personal_notices p
  WHERE p.status = 'pending'
    AND (p.next_attempt_at IS NULL OR p.next_attempt_at <= now())
    -- Its own switch, and those that guard the channel. A missing row counts as closed.
    AND NOT EXISTS (
      SELECT 1 FROM unnest(p.controls) c
      LEFT JOIN public.delivery_kill_switch s ON s.target = c
      WHERE s.killed IS DISTINCT FROM false)
    -- One at a time for each member and pick, in order, so a correction never overtakes its result.
    AND NOT EXISTS (
      SELECT 1 FROM public.personal_notices e
      WHERE e.discord_id = p.discord_id AND e.pick_id = p.pick_id AND e.id < p.id AND e.status IN ('pending', 'sending'))
  -- A result can wait a moment. A line or player alert cannot.
  ORDER BY p.expires_at NULLS LAST, p.id
  LIMIT 1
  FOR UPDATE OF p SKIP LOCKED;
  IF v_id IS NULL THEN RETURN; END IF;

  RETURN QUERY
  UPDATE public.personal_notices p
     SET status = 'sending', worker = p_worker, attempts = p.attempts + 1,
         lease_until = now() + make_interval(secs => p_lease_seconds), error = NULL, changed_at = clock_timestamp()
    FROM public.pick_follows w
   WHERE p.id = v_id AND w.discord_id = p.discord_id AND w.pick_id = p.pick_id
  RETURNING p.id, p.discord_id, w.channel_id, p.pick_id, p.kind, p.body, p.attempts, p.expires_at;
END;
$$;

-- sent, refused, retry and unresolved mean what they mean in finish_pick_notice.
-- blocked: the member does not accept private messages. no-access: their membership ended.
-- Both stop everything for that member, so the bot does not keep trying.
CREATE FUNCTION public.finish_personal_notice(
  p_id bigint, p_worker text, p_attempt integer, p_outcome text, p_message_id text, p_error text, p_retry_seconds integer)
RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status text;
  v_member text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'refused', 'retry', 'unresolved', 'blocked', 'no-access')
     OR (p_outcome = 'sent' AND coalesce(btrim(p_message_id), '') = '') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'unknown outcome, or sent without a message id';
  END IF;
  UPDATE public.personal_notices p
     SET status = CASE
           WHEN p_outcome IN ('blocked', 'no-access') THEN 'stopped'
           WHEN p_outcome <> 'retry' THEN p_outcome
           WHEN p.attempts >= 8 THEN 'refused' ELSE 'pending' END,
         message_id = p_message_id, error = p_error, lease_until = NULL,
         next_attempt_at = CASE WHEN p_outcome = 'retry' THEN now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 5), 1)) END,
         changed_at = clock_timestamp()
   WHERE p.id = p_id AND p.worker = p_worker AND p.attempts = p_attempt AND p.status IN ('sending', 'unresolved')
  RETURNING p.status, p.discord_id INTO v_status, v_member;
  IF v_member IS NOT NULL AND p_outcome IN ('blocked', 'no-access') THEN
    PERFORM public.stop_pick_follows(v_member, NULL, p_outcome);
  END IF;
  RETURN v_status;
END;
$$;

-- Default grants would open new public objects to the browser key. A scratch database used to
-- rehearse migrations has none of these roles, so each is named only where it exists.
REVOKE ALL ON public.pick_follows, public.personal_notices FROM PUBLIC;
DO $$
DECLARE
  v_functions constant text[] := ARRAY[
    'follow_pick(text, uuid, text)',
    'stop_pick_follows(text, uuid, text)',
    'claim_personal_notice(text, integer)',
    'finish_personal_notice(bigint, text, integer, text, text, text, integer)'];
  v_function text;
  v_role text;
BEGIN
  FOREACH v_function IN ARRAY v_functions LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', v_function);
  END LOOP;
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON public.pick_follows, public.personal_notices FROM %I', v_role);
    FOREACH v_function IN ARRAY v_functions LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', v_function, v_role);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.pick_follows, public.personal_notices TO service_role;
    FOREACH v_function IN ARRAY v_functions LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', v_function);
    END LOOP;
  END IF;
END;
$$;

COMMENT ON TABLE public.pick_follows IS 'personal-alerts: a member asked to hear about a pick. Delete a member''s rows to forget them.';
COMMENT ON TABLE public.personal_notices IS 'personal-alerts: one private message to one member about one event.';
