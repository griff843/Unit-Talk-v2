-- Rollback for the eight dropped indexes of the old price table (WORK-2026122521).
-- Rebuilding these takes about 0.8 GB and blocks writes to the quarantine, which has none.
create index if not exists idx_provider_offers_closing_snapshot_id_desc ON public.provider_offers_legacy_quarantine USING btree (snapshot_at DESC, id DESC) WHERE (is_closing = true);
create index if not exists provider_offers_provider_event_idx ON public.provider_offers_legacy_quarantine USING btree (provider_key, provider_event_id);
create index if not exists provider_offers_bookmaker_key_idx ON public.provider_offers_legacy_quarantine USING btree (provider_key, provider_event_id, bookmaker_key) WHERE (bookmaker_key IS NOT NULL);
create index if not exists provider_offers_provider_key_idx ON public.provider_offers_legacy_quarantine USING btree (provider_key);
create index if not exists idx_provider_offers_is_closing ON public.provider_offers_legacy_quarantine USING btree (is_closing);
create index if not exists idx_provider_offers_closing_recent_snapshot_desc ON public.provider_offers_legacy_quarantine USING btree (snapshot_at DESC) WHERE ((is_closing = true) AND (snapshot_at >= '2026-03-01 00:00:00+00'::timestamptz));
create index if not exists provider_offers_opening_scan_idx ON public.provider_offers_legacy_quarantine USING btree (provider_key, snapshot_at DESC) WHERE ((is_opening = true) AND (over_odds IS NOT NULL) AND (under_odds IS NOT NULL) AND (line IS NOT NULL) AND (provider_participant_id IS NOT NULL));
create index if not exists idx_provider_offers_unclosed_event_snapshot_desc ON public.provider_offers_legacy_quarantine USING btree (provider_event_id, snapshot_at DESC) WHERE (is_closing = false);
