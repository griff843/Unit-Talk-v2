-- DEMO B (never merged, WORK-2026120704 evidence): an ordinary additive migration.
-- Nullable column, so it applies on an empty DB and on the populated previous-release DB.
alter table public.sports add column if not exists display_note text;
