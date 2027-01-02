-- A member's first weeks: private reminders for the owner on days 2 and 20, and one message from
-- the bot on day 5 to a member who asked for it. Nothing is sent until someone opens a switch:
--   'member-reminders'  the owner's reminders, in the channel only they see
--   'member-day-five'   the welcome and the day 5 message
-- Neither row is created here, and a missing row counts as closed.
--
-- member_weeks_settings  where messages go, and when the member list was last read
-- member_weeks_people    who joined a paid plan, when, and whether the bot may message them
-- member_weeks_messages  one row for each person and day, and how it went
--
-- It reads and changes no other table except the switches, which it only reads.
--
-- FAIL-CLOSED-PRECONDITION: public.member_weeks_settings, public.member_weeks_people, public.member_weeks_messages
DO $$
BEGIN
  IF to_regclass('public.member_weeks_settings') IS NOT NULL
     OR to_regclass('public.member_weeks_people') IS NOT NULL
     OR to_regclass('public.member_weeks_messages') IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42P07',
      MESSAGE = 'a member_weeks table already exists; refusing to apply over a relation this migration did not create.';
  END IF;
END;
$$;

CREATE TABLE public.member_weeks_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- The channel only the owner sees. Reminders and members' answers go here.
  owner_channel_id text CHECK (owner_channel_id ~ '^[0-9]{17,20}$'),
  -- Rooms the bot's messages link to. Without all three the bot messages no member.
  cappers_channel_id text CHECK (cappers_channel_id ~ '^[0-9]{17,20}$'),
  recaps_channel_id text CHECK (recaps_channel_id ~ '^[0-9]{17,20}$'),
  help_channel_id text CHECK (help_channel_id ~ '^[0-9]{17,20}$'),
  last_read_at timestamptz
);
INSERT INTO public.member_weeks_settings DEFAULT VALUES;

CREATE TABLE public.member_weeks_people (
  discord_id text PRIMARY KEY CHECK (discord_id ~ '^[0-9]{17,20}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  plan text CHECK (plan IN ('trial', 'vip', 'vip-plus')),
  is_staff boolean NOT NULL DEFAULT false,
  -- First seen holding a paid role. Null for someone who never held one.
  joined_at timestamptz,
  -- Already a member when reading started, so none of this is for them.
  was_here boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  said_yes_at timestamptz,
  stopped_at timestamptz,
  private_channel_id text CHECK (private_channel_id ~ '^[0-9]{17,20}$'),
  CHECK (said_yes_at IS NULL OR private_channel_id IS NOT NULL)
);

CREATE TABLE public.member_weeks_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  discord_id text NOT NULL REFERENCES public.member_weeks_people (discord_id) ON DELETE CASCADE,
  day integer NOT NULL CHECK (day IN (2, 5, 20)),
  due_at timestamptz NOT NULL,
  -- answered: the owner tapped Done. Only reminders are ever sent a second time.
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'answered', 'refused', 'unresolved', 'expired')),
  attempts integer NOT NULL DEFAULT 0,
  reminded integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  worker text,
  lease_until timestamptz,
  message_id text,
  error text,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (discord_id, day)
);

ALTER TABLE public.member_weeks_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_weeks_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_weeks_messages ENABLE ROW LEVEL SECURITY;

-- 1 PM Eastern, some days after the Eastern day of p_from.
CREATE FUNCTION public.member_weeks_one_pm(p_from timestamptz, p_days integer)
RETURNS timestamptz
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  SELECT ((p_from AT TIME ZONE 'America/New_York')::date + p_days + time '13:00') AT TIME ZONE 'America/New_York';
$$;

CREATE FUNCTION public.member_weeks_open(p_switch text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  SELECT coalesce((SELECT NOT s.killed FROM public.delivery_kill_switch s WHERE s.target = p_switch), false)
    AND CASE p_switch
      WHEN 'member-reminders' THEN c.owner_channel_id IS NOT NULL
      -- A member's answer goes to the owner's channel, so day 5 needs that one too.
      ELSE c.owner_channel_id IS NOT NULL AND c.cappers_channel_id IS NOT NULL
        AND c.recaps_channel_id IS NOT NULL AND c.help_channel_id IS NOT NULL END
  FROM public.member_weeks_settings c;
$$;

-- Saves everyone who holds a paid role right now: [{"id","name","plan","staff"}].
-- The first read, and the first after a day without one, can't tell who is new. Everyone it finds
-- for the first time counts as already here. Returns how many people are new.
CREATE FUNCTION public.member_weeks_read(p_members jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_last timestamptz;
  v_now timestamptz := clock_timestamp();
  v_first boolean;
  v_new integer;
BEGIN
  IF p_members IS NULL OR jsonb_typeof(p_members) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'member_weeks_read needs a list of members';
  END IF;
  SELECT last_read_at INTO v_last FROM public.member_weeks_settings FOR UPDATE;
  v_first := v_last IS NULL OR v_last < v_now - interval '1 day';

  WITH seen AS (
    SELECT DISTINCT ON (e ->> 'id') e ->> 'id' AS id, left(e ->> 'name', 100) AS name,
      e ->> 'plan' AS plan, coalesce((e ->> 'staff')::boolean, false) AS staff
    FROM jsonb_array_elements(p_members) e
  ), fresh AS (
    SELECT s.id FROM seen s
    LEFT JOIN public.member_weeks_people p ON p.discord_id = s.id
    WHERE p.joined_at IS NULL AND NOT coalesce(p.was_here, false)
  ), saved AS (
    INSERT INTO public.member_weeks_people AS p (discord_id, name, plan, is_staff, joined_at, was_here, last_seen_at)
    SELECT s.id, s.name, s.plan, s.staff, CASE WHEN NOT v_first THEN v_now END, v_first, v_now FROM seen s
    ON CONFLICT (discord_id) DO UPDATE SET
      name = excluded.name, plan = excluded.plan, is_staff = excluded.is_staff, last_seen_at = v_now,
      joined_at = CASE WHEN p.was_here THEN p.joined_at ELSE coalesce(p.joined_at, excluded.joined_at) END,
      was_here = p.was_here OR (p.joined_at IS NULL AND v_first)
    RETURNING 1
  )
  SELECT CASE WHEN v_first THEN 0 ELSE (SELECT count(*) FROM fresh) END INTO v_new;
  UPDATE public.member_weeks_settings SET last_read_at = v_now;
  RETURN v_new;
END;
$$;

-- Makes the messages that are due, then takes one and marks it as being sent.
CREATE FUNCTION public.member_weeks_claim(p_worker text, p_lease_seconds integer)
RETURNS TABLE (id bigint, day integer, attempt integer, channel_id text, discord_id text, name text, plan text, joined_at timestamptz, reminded integer)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  v_id bigint;
BEGIN
  IF coalesce(btrim(p_worker), '') = '' OR p_lease_seconds IS NULL OR p_lease_seconds < 60 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'member_weeks_claim needs a worker and a lease of at least 60 seconds';
  END IF;

  -- The sender stopped after claiming. Discord may have the message.
  UPDATE public.member_weeks_messages m
     SET status = 'unresolved', error = 'the sender stopped before recording an outcome', changed_at = clock_timestamp()
   WHERE m.status = 'sending' AND m.lease_until < now();

  INSERT INTO public.member_weeks_messages (discord_id, day, due_at)
  SELECT p.discord_id, d.day, due.at
  FROM public.member_weeks_people p
  CROSS JOIN (VALUES (2, 'member-reminders'), (5, 'member-day-five'), (20, 'member-reminders')) d (day, switch)
  CROSS JOIN LATERAL (SELECT public.member_weeks_one_pm(p.joined_at, d.day) AS at) due
  WHERE p.joined_at IS NOT NULL AND NOT p.was_here AND public.member_weeks_open(d.switch)
    AND due.at <= now() AND due.at > now() - CASE d.day WHEN 5 THEN interval '1 day' ELSE interval '3 days' END
    AND (d.day <> 5 OR (p.said_yes_at IS NOT NULL AND p.stopped_at IS NULL))
  ON CONFLICT (discord_id, day) DO NOTHING;

  -- No answer to a reminder: ask once more the next day. The owner may see it twice, never a member.
  UPDATE public.member_weeks_messages m
     SET status = 'pending', due_at = public.member_weeks_one_pm(m.due_at, 1), next_attempt_at = NULL, changed_at = clock_timestamp()
   WHERE m.day <> 5 AND m.status IN ('sent', 'unresolved') AND m.reminded < 2
     AND public.member_weeks_one_pm(m.due_at, 1) <= now();

  UPDATE public.member_weeks_messages m
     SET status = 'expired', changed_at = clock_timestamp()
   WHERE m.status = 'pending'
     AND m.due_at <= now() - CASE m.day WHEN 5 THEN interval '1 day' ELSE interval '3 days' END;

  SELECT m.id INTO v_id
  FROM public.member_weeks_messages m
  JOIN public.member_weeks_people p ON p.discord_id = m.discord_id
  CROSS JOIN public.member_weeks_settings c
  WHERE m.status = 'pending' AND m.due_at <= now()
    AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= now())
    AND public.member_weeks_open(CASE m.day WHEN 5 THEN 'member-day-five' ELSE 'member-reminders' END)
    -- Still holding the role at the last read, and that read is recent.
    AND p.last_seen_at = c.last_read_at AND c.last_read_at > now() - interval '30 minutes'
    AND NOT p.is_staff
    AND (m.day <> 5 OR (p.said_yes_at IS NOT NULL AND p.stopped_at IS NULL))
  ORDER BY m.due_at, m.id
  LIMIT 1
  FOR UPDATE OF m SKIP LOCKED;
  IF v_id IS NULL THEN RETURN; END IF;

  RETURN QUERY
  UPDATE public.member_weeks_messages m
     SET status = 'sending', worker = p_worker, attempts = m.attempts + 1, error = NULL,
         lease_until = now() + make_interval(secs => p_lease_seconds), changed_at = clock_timestamp()
    FROM public.member_weeks_people p, public.member_weeks_settings c
   WHERE m.id = v_id AND p.discord_id = m.discord_id
  RETURNING m.id, m.day, m.attempts, CASE m.day WHEN 5 THEN p.private_channel_id ELSE c.owner_channel_id END,
    p.discord_id, p.name, p.plan, p.joined_at, m.reminded;
END;
$$;

-- sent, refused, retry and unresolved mean what they mean in finish_pick_notice.
-- blocked: the member does not accept private messages, so the bot stops trying.
CREATE FUNCTION public.member_weeks_finish(
  p_id bigint, p_worker text, p_attempt integer, p_outcome text, p_message_id text, p_error text, p_retry_seconds integer)
RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status text;
  v_member text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'refused', 'retry', 'unresolved', 'blocked')
     OR (p_outcome = 'sent' AND coalesce(btrim(p_message_id), '') = '') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'unknown outcome, or sent without a message id';
  END IF;
  UPDATE public.member_weeks_messages m
     SET status = CASE p_outcome WHEN 'blocked' THEN 'refused' WHEN 'retry' THEN 'pending' ELSE p_outcome END,
         reminded = m.reminded + CASE WHEN m.day <> 5 AND p_outcome IN ('sent', 'unresolved') THEN 1 ELSE 0 END,
         message_id = p_message_id, error = p_error, lease_until = NULL,
         next_attempt_at = CASE WHEN p_outcome = 'retry' THEN now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 60), 1)) END,
         changed_at = clock_timestamp()
   WHERE m.id = p_id AND m.worker = p_worker AND m.attempts = p_attempt AND m.status = 'sending'
  RETURNING m.status, m.discord_id INTO v_status, v_member;
  IF v_member IS NOT NULL AND p_outcome = 'blocked' THEN
    UPDATE public.member_weeks_people SET stopped_at = now() WHERE discord_id = v_member;
  END IF;
  RETURN v_status;
END;
$$;

-- The owner tapped a reminder: 'done' ends it, 'later' brings it back the next day at 1 PM.
CREATE FUNCTION public.member_weeks_answer(p_id bigint, p_answer text)
RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_answer IS NULL OR p_answer NOT IN ('done', 'later') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'the answer is done or later';
  END IF;
  UPDATE public.member_weeks_messages m
     SET status = CASE p_answer WHEN 'done' THEN 'answered' ELSE 'pending' END,
         due_at = CASE p_answer WHEN 'done' THEN m.due_at ELSE public.member_weeks_one_pm(now(), 1) END,
         reminded = CASE p_answer WHEN 'done' THEN m.reminded ELSE 0 END,
         next_attempt_at = NULL, changed_at = clock_timestamp()
   -- 'sending' too: the owner can tap before the send is recorded. Recording it then changes nothing.
   WHERE m.id = p_id AND m.day <> 5 AND m.status IN ('sending', 'sent', 'unresolved', 'pending');
  RETURN FOUND;
END;
$$;

-- The member tapped the yes button, or asked the bot to stop (no channel).
CREATE FUNCTION public.member_weeks_permission(p_discord_id text, p_name text, p_private_channel_id text)
RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
  INSERT INTO public.member_weeks_people AS p (discord_id, name, said_yes_at, stopped_at, private_channel_id)
  VALUES (p_discord_id, left(p_name, 100), CASE WHEN p_private_channel_id IS NOT NULL THEN now() END,
    CASE WHEN p_private_channel_id IS NULL THEN now() END, p_private_channel_id)
  ON CONFLICT (discord_id) DO UPDATE SET
    said_yes_at = coalesce(excluded.said_yes_at, p.said_yes_at),
    stopped_at = excluded.stopped_at,
    private_channel_id = coalesce(excluded.private_channel_id, p.private_channel_id);
$$;

-- Default grants would open new public objects to the browser key. A scratch database used to
-- rehearse migrations has none of these roles, so each is named only where it exists.
DO $$
DECLARE
  v_functions constant text[] := ARRAY[
    'member_weeks_one_pm(timestamptz, integer)',
    'member_weeks_open(text)',
    'member_weeks_read(jsonb)',
    'member_weeks_claim(text, integer)',
    'member_weeks_finish(bigint, text, integer, text, text, text, integer)',
    'member_weeks_answer(bigint, text)',
    'member_weeks_permission(text, text, text)'];
  v_tables constant text := 'public.member_weeks_settings, public.member_weeks_people, public.member_weeks_messages';
  v_function text;
  v_role text;
BEGIN
  EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', v_tables);
  FOREACH v_function IN ARRAY v_functions LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', v_function);
  END LOOP;
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON %s FROM %I', v_tables, v_role);
    FOREACH v_function IN ARRAY v_functions LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', v_function, v_role);
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO service_role', v_tables);
    FOREACH v_function IN ARRAY v_functions LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', v_function);
    END LOOP;
  END IF;
END;
$$;

COMMENT ON TABLE public.member_weeks_settings IS 'member-weeks: where first-weeks messages go. One row.';
COMMENT ON TABLE public.member_weeks_people IS 'member-weeks: who joined and whether the bot may message them. Delete a row to forget someone.';
COMMENT ON TABLE public.member_weeks_messages IS 'member-weeks: one reminder or message for one person and day.';
