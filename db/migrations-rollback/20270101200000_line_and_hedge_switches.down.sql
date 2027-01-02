-- Rollback of 20270101200000_line_and_hedge_switches: line updates and hedges need only 'pick-updates' again.
-- It refuses while 'pick-updates' is open, because line updates being saved would then post.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.delivery_kill_switch WHERE target = 'pick-updates' AND NOT killed) THEN
    RAISE EXCEPTION 'close pick-updates first: line updates would start posting';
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
  VALUES (v_fact, v_route.channel_id, v_route.controls);
  RETURN true;
END;
$$;

DROP FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz, jsonb);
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
REVOKE ALL ON FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz) FROM %I', v_role);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz) TO service_role;
  END IF;
END;
$$;

COMMIT;
