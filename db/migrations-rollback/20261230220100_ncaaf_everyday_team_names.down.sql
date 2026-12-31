-- WORK-2026122594 rollback: put the NCAA names back on the college football teams this migration renamed.
BEGIN;

UPDATE public.participants
SET display_name = metadata->>'institutionName',
    metadata = metadata - 'institutionName',
    updated_at = now()
WHERE participant_type = 'team'
  AND sport = 'NCAAF'
  AND metadata->>'seedIssue' = 'UTV2-1971'
  AND metadata ? 'institutionName';

COMMIT;
