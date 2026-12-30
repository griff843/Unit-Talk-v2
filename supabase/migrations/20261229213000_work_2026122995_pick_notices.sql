-- WORK-2026122995: pick notices. Off until settings.owns_results is turned on.
--
-- Today a result is posted by a direct request after the settlement commits. If that request
-- is held by a switch, fails or is cut off, the result is never posted. Here the settlement
-- and the need to tell members are saved in one transaction, and the worker sends it later.
--
-- pick_notice_facts    what happened to a published pick, once
-- pick_notices         who must be told, and how that went
-- pick_notice_settings who posts results: this module, or the existing direct request
--
-- Pick, lifecycle, outbox and receipt tables and functions are not changed. The one addition
-- to an existing table is the trigger on settlement_records.
--
-- FAIL-CLOSED-PRECONDITION: public.pick_notice_facts, public.pick_notices, public.pick_notice_settings
DO $$
BEGIN
  IF to_regclass('public.pick_notice_facts') IS NOT NULL
     OR to_regclass('public.pick_notices') IS NOT NULL
     OR to_regclass('public.pick_notice_settings') IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42P07',
      MESSAGE = 'a pick notice table already exists; WORK-2026122995 refuses to apply over a relation it did not create.';
  END IF;
END;
$$;

CREATE TABLE public.pick_notice_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  owns_results boolean NOT NULL DEFAULT false,
  changed_by text,
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.pick_notice_settings DEFAULT VALUES;

CREATE TABLE public.pick_notice_facts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fact_key text NOT NULL UNIQUE,
  -- repeat: a settlement that changed nothing. It has no notice; the row records that it was handled here.
  kind text NOT NULL CHECK (kind IN ('result', 'correction', 'repeat', 'line', 'availability')),
  pick_id uuid NOT NULL,
  body jsonb NOT NULL,
  expires_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX pick_notice_facts_pick_idx ON public.pick_notice_facts (pick_id, id);

CREATE TABLE public.pick_notices (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fact_id bigint NOT NULL REFERENCES public.pick_notice_facts (id),
  channel_id text NOT NULL CHECK (channel_id ~ '^[0-9]+$'),
  -- Every one of these delivery_kill_switch rows must exist and be open.
  controls text[] NOT NULL CHECK (cardinality(controls) > 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'refused', 'unresolved', 'expired')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  worker text,
  lease_until timestamptz,
  message_id text,
  error text,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (fact_id, channel_id)
);
CREATE INDEX pick_notices_waiting_idx ON public.pick_notices (id) WHERE status = 'pending';
CREATE INDEX pick_notices_sending_idx ON public.pick_notices (lease_until) WHERE status = 'sending';

ALTER TABLE public.pick_notice_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pick_notice_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pick_notices ENABLE ROW LEVEL SECURITY;

-- Where the pick's own post went, and which switches guard that place. No row means nobody
-- may be told: Track Only, never delivered, a dry run, or an official pick that was not
-- authorized. The authorization test matches readHumanCapperDeliveryAuthorization.
CREATE FUNCTION public.pick_notice_route(p_pick_id uuid, p_is_result boolean)
RETURNS TABLE (channel_id text, controls text[])
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  WITH sent AS (
    SELECT o.id, o.target, k.metadata -> 'deliveryAuthorization' AS auth
    FROM public.picks k
    JOIN public.distribution_outbox o ON o.pick_id = k.id
    WHERE k.id = p_pick_id
      AND k.metadata ->> 'distributionMode' IS DISTINCT FROM 'track-only'
      AND o.status = 'sent'
      AND o.target LIKE 'discord:%'
      AND coalesce(o.idempotency_key, '') NOT LIKE 'recap:%'
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT 1
  ), judged AS (
    SELECT s.*, substr(s.target, 9) AS switch,
      coalesce(s.auth ->> 'version' = 'human-capper-delivery/v1' AND s.auth ->> 'decision' = 'authorized'
        AND s.auth ->> 'authority' = 'server-allowlist' AND jsonb_typeof(s.auth -> 'decidedAt') = 'string', false) AS authorized
    FROM sent s
  ), placed AS (
    SELECT j.*, (
      SELECT coalesce(substring(r.payload ->> 'channelId' FROM '^\s*([0-9]+)\s*$'),
                      substring(r.channel FROM '^(?:discord:)?([0-9]+)$'))
      FROM public.distribution_receipts r
      WHERE r.outbox_id = j.id AND r.receipt_type = 'discord.message'
      ORDER BY r.recorded_at DESC, r.id DESC
      LIMIT 1) AS place
    FROM judged j
  )
  SELECT p.place,
    ARRAY['pick-updates']
      || CASE WHEN p.switch = 'canary' THEN '{}'::text[] ELSE ARRAY[p.switch] END
      || CASE WHEN p.authorized OR p.switch = 'official-picks'
              THEN ARRAY['official-picks'] || CASE WHEN p_is_result THEN ARRAY['human-capper-recaps'] ELSE '{}'::text[] END
              ELSE '{}'::text[] END
  FROM placed p
  WHERE p.place IS NOT NULL AND (p.authorized OR p.switch <> 'official-picks');
$$;

CREATE FUNCTION public.pick_notice_save(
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
  VALUES (v_fact, v_route.channel_id, v_route.controls);
  RETURN true;
END;
$$;

-- For the line-move and availability planners. The same key is saved once, however often it is planned.
CREATE FUNCTION public.record_pick_notice(
  p_key text, p_kind text, p_pick_id uuid, p_title text, p_text text, p_expires_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('line', 'availability') OR p_expires_at IS NULL
     OR coalesce(btrim(p_key), '') = '' OR coalesce(btrim(p_title), '') = '' OR coalesce(btrim(p_text), '') = '' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'a pick update needs a key, a known kind, a title, text and an expiry';
  END IF;
  -- Waits for a settlement in progress, so an update is never saved for a pick that just closed.
  PERFORM 1 FROM public.picks WHERE id = p_pick_id AND status = 'posted' FOR SHARE;
  IF NOT FOUND OR p_expires_at <= now() THEN RETURN false; END IF;
  RETURN public.pick_notice_save(p_key, p_kind, p_pick_id,
    jsonb_build_object('title', p_title, 'text', p_text), p_expires_at);
END;
$$;

-- One settlement becomes at most one fact, in the settlement's own transaction. Runs with its
-- owner's rights so that a missing grant cannot make a settlement fail.
CREATE FUNCTION public.pick_notice_on_settlement()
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
CREATE TRIGGER pick_notice_on_settlement
  AFTER INSERT ON public.settlement_records
  FOR EACH ROW EXECUTE FUNCTION public.pick_notice_on_settlement();

-- True when this settlement's result is this module's to send, so the direct request must not.
CREATE FUNCTION public.pick_notice_owns_settlement(p_settlement_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.pick_notice_facts WHERE fact_key = 'settlement:' || p_settlement_id::text);
$$;

-- Takes one notice and marks it as being sent. Call it just before the request to Discord.
CREATE FUNCTION public.claim_pick_notice(p_worker text, p_lease_seconds integer)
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

-- sent: Discord returned a message id. refused: Discord said no, or it can never be sent.
-- retry: it certainly was not sent. unresolved: it may have been sent.
CREATE FUNCTION public.finish_pick_notice(
  p_id bigint, p_worker text, p_attempt integer, p_outcome text, p_message_id text, p_error text, p_retry_seconds integer)
RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'refused', 'retry', 'unresolved')
     OR (p_outcome = 'sent' AND coalesce(btrim(p_message_id), '') = '') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'unknown outcome, or sent without a message id';
  END IF;
  UPDATE public.pick_notices n
     SET status = CASE WHEN p_outcome <> 'retry' THEN p_outcome WHEN n.attempts >= 8 THEN 'refused' ELSE 'pending' END,
         message_id = p_message_id, error = p_error, lease_until = NULL,
         next_attempt_at = CASE WHEN p_outcome = 'retry' THEN now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 5), 1)) END,
         changed_at = clock_timestamp()
   -- A late answer still settles a notice whose lease ran out, but never one that was tried again.
   WHERE n.id = p_id AND n.worker = p_worker AND n.attempts = p_attempt AND n.status IN ('sending', 'unresolved')
  RETURNING n.status INTO v_status;
  RETURN v_status;
END;
$$;

-- Default grants would open new public objects to the browser key. A scratch database used to
-- rehearse migrations has none of these roles, so each is named only where it exists.
REVOKE ALL ON public.pick_notice_settings, public.pick_notice_facts, public.pick_notices FROM PUBLIC;
DO $$
DECLARE
  v_functions constant text[] := ARRAY[
    'pick_notice_route(uuid, boolean)',
    'pick_notice_save(text, text, uuid, jsonb, timestamptz)',
    'record_pick_notice(text, text, uuid, text, text, timestamptz)',
    'pick_notice_on_settlement()',
    'pick_notice_owns_settlement(uuid)',
    'claim_pick_notice(text, integer)',
    'finish_pick_notice(bigint, text, integer, text, text, text, integer)'];
  v_function text;
  v_role text;
BEGIN
  FOREACH v_function IN ARRAY v_functions LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', v_function);
  END LOOP;
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON public.pick_notice_settings, public.pick_notice_facts, public.pick_notices FROM %I', v_role);
    FOREACH v_function IN ARRAY v_functions LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', v_function, v_role);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE ON public.pick_notice_facts, public.pick_notices TO service_role;
    GRANT SELECT, UPDATE ON public.pick_notice_settings TO service_role;
    FOREACH v_function IN ARRAY v_functions LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', v_function);
    END LOOP;
  END IF;
END;
$$;

COMMENT ON TABLE public.pick_notice_facts IS 'WORK-2026122995: what happened to a published pick. One row per event, never edited.';
COMMENT ON TABLE public.pick_notices IS 'WORK-2026122995: one message to one channel about one fact.';
COMMENT ON TABLE public.pick_notice_settings IS 'WORK-2026122995: owns_results = true makes this module, not the direct request, post results.';
