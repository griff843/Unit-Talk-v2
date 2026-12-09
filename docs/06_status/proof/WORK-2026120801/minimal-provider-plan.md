# WORK-2026120801 — Minimal provider usage and rollback plan

MERGE_SHA: pending merge

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1897
Execution SHA: 7efb23b4d78e01f8af06a220022d031c6bf58a80

Anchor: `7efb23b4d78e01f8af06a220022d031c6bf58a80` is the lane head admitted by `ops:lane-start`. Only proof-path commits follow it. The measurements below were taken on the baseline `main` `6594c29336e5c35736223a2b206251351c1652a8` and are not re-measured at the anchor.

Status: proposal for Griff. Written 2026-12-08 against `main` `6594c29`. It changes nothing: no key, purchase, activation, deploy, schedule or production write follows from it. SGO purchase and activation remain Griff's separate gate (reserved decisions 3 and 8 in `CLAUDE.md`), and the Odds API stays inside Amendment A1 of `docs/05_operations/PROVIDER_AUTHORITY_LOCK.md`.

## What is proven without a provider

Fixture and staging evidence for ingestion, matching, grading and closing-line plumbing is in `provider-prerequisites-evidence.md`. What cannot be proven without a live provider: real-feed freshness, actual credit and object consumption, and CLV coverage on real closing lines.

## Smallest useful reactivation (when Griff opens the SGO gate)

| Setting | Value | Why |
|---|---|---|
| Provider | SGO Pro only (`PROVIDER_AUTHORITY_LOCK.md`) | Rookie has no Pinnacle, so no valid CLV |
| Leagues | `UNIT_TALK_INGESTOR_LEAGUES` = one league in season (for example `NBA`) | Smallest real feed that exercises props and game lines |
| Cadence | `UNIT_TALK_INGESTOR_OFFPEAK_POLL_MS=300000`, `UNIT_TALK_INGESTOR_PEAK_POLL_MS=300000` | One cycle every five minutes; at most 288 cycles a day |
| Pages per cycle | Fixed ceiling `MAX_SGO_PAGINATION_PAGES=100` at `SGO_EVENTS_PAGE_LIMIT=100` (`sgo-fetcher.ts`, `sgo-request-contract.ts`) | Hard upper bound on objects per cycle |
| Delivery | All four targets stay kill-switched; picks stay Track Only | Reactivation proves data, not delivery |
| Duration | Seven days, then stop and read the evidence | Enough for real closing lines on settled games |

Cost bound: SGO charges per event object returned, with plan caps of 50,000 requests an hour, 300,000 objects an hour and 7,000,000 objects a day (`PROVIDER_KNOWLEDGE_BASE.md` §1.2). One league at five-minute cadence stays orders of magnitude under those caps. The dollar cost is the plan price Griff chooses; this plan adds no usage-based spend beyond it.

## How usage is observed

- Every ingestor cycle reads `sgoUsage` from `GET /v2/account/usage` (`ingestor-runner.ts`), and key selection probes the same endpoint before use (`sgo-key-manager.ts`).
- Read daily during the seven days: objects and credits used against limit, `ingestor.cycle` system runs, newest `provider_offers` and `game_results` timestamps, and grading `skipped_reasons`.
- Stop early if usage passes 10% of any daily cap, if a cycle fails closed three times in a row, or if grading reports identity skips (`event_match_ambiguous`, `event_id_mismatch`) on real events.

## Exit evidence after seven days

1. Ingestion: fresh `provider_offers` for the chosen league, archive rows present, no quarantine growth.
2. Matching: real events and results link with zero ambiguity skips.
3. Grading: Track Only picks on that league grade automatically, skips classified.
4. CLV: `pick_offer_snapshots` rows with `snapshot_kind = 'closing_for_clv'` for graded picks, measured against the readiness contract's CLV dimension.

## Rollback

Each step is a configuration change, not code, and none deletes data.

1. Set `UNIT_TALK_INGESTOR_AUTORUN=false` (or stop the ingestor), so no further provider calls are made.
2. Remove the SGO key from the runtime environment (Griff, secrets are reserved).
3. Leave ingested rows in place: they are provenance-tagged and Track Only, so nothing reaches members. Any deletion is production data deletion and stays Griff's decision.
4. Record the stop and its reason in `docs/mission/plan-readings.md`.

## Decisions this needs from Griff, in one place

1. Whether and when to buy or renew SGO Pro, and which league to start with.
2. Setting the key in production and dispatching the deploy that turns ingestion on.
3. Whether the seven-day read-out is enough to call the provider prerequisites done.
