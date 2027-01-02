-- Line updates and hedges each get a delivery switch of their own.
--
-- 'pick-updates' alone used to open every kind of update. Now a line update also needs
-- 'line-updates' and a hedge also needs 'hedge-updates'. Neither has a row, and a missing row
-- counts as closed, so both stay silent until one is opened. Results, corrections and player
-- updates keep the switches they had.
--
-- An update can now also carry the numbers behind its words. A caller that sends none works as
-- before. The code that saves line updates always sends them, so without this migration it saves
-- nothing, rather than an update that 'pick-updates' alone would post.
--
-- An update saved before this keeps its old switches and expires within 15 minutes.
--
-- It refuses to overwrite a function of the new shape that someone else created.
-- FAIL-CLOSED-PRECONDITION: public.record_pick_notice(text, text, uuid, text, text, timestamptz, jsonb)
BEGIN;

DO $precondition$
BEGIN
  IF to_regprocedure('public.record_pick_notice(text, text, uuid, text, text, timestamptz, jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42723', MESSAGE = 'public.record_pick_notice(text, text, uuid, text, text, timestamptz, jsonb) already exists';
  END IF;
END;
$precondition$;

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

-- A second version beside the first would make a call without details ambiguous.
DROP FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz);
CREATE FUNCTION public.record_pick_notice(
  p_key text, p_kind text, p_pick_id uuid, p_title text, p_text text, p_expires_at timestamptz,
  p_details jsonb DEFAULT NULL)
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
    jsonb_strip_nulls(jsonb_build_object('title', p_title, 'text', p_text, 'details', p_details)), p_expires_at);
END;
$$;
REVOKE ALL ON FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz, jsonb) FROM %I', v_role);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.record_pick_notice(text, text, uuid, text, text, timestamptz, jsonb) TO service_role;
  END IF;
END;
$$;

COMMIT;
