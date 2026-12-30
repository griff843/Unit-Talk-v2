-- Read-only export of the catalog the Smart Form really reads. One SELECT, one JSON value.
--   psql "$URL" -XAt -f export-baseline.sql > baseline.json
-- It holds public sports names and ids only. It reads no pick, user or delivery table.
SELECT jsonb_build_object(
  'exportedAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'sports', (
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'display_name', display_name) ORDER BY id), '[]')
    FROM public.sports
  ),
  'leagues', (
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'sport_id', sport_id, 'display_name', display_name) ORDER BY id), '[]')
    FROM public.leagues
  ),
  'participants', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', id,
      'external_id', external_id,
      'participant_type', participant_type,
      'sport', sport,
      'league', league,
      'display_name', display_name,
      'metadata', metadata
    ) ORDER BY id), '[]')
    FROM public.participants
    WHERE participant_type IN ('team', 'player')
  )
);
