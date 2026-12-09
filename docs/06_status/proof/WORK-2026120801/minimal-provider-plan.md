# WORK-2026120801 — Minimal provider usage and rollback plan

MERGE_SHA: pending merge

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1897
Execution SHA: 7efb23b4d78e01f8af06a220022d031c6bf58a80

Anchor: `7efb23b4d78e01f8af06a220022d031c6bf58a80` is the lane head admitted by `ops:lane-start`. Only proof-path commits follow it. The measurements below were taken on the baseline `main` `6594c29336e5c35736223a2b206251351c1652a8` and are not re-measured at the anchor.

Status: proposal for Griff, not decision-ready on usage (see "Usage bounds"). Written 2026-12-08 against `main` `6594c29`. It changes nothing: no key, purchase, activation, deploy, schedule or production write follows from it. SGO purchase and activation remain Griff's separate gate (reserved decisions 3 and 8 in `CLAUDE.md`), and the Odds API stays inside Amendment A1 of `docs/05_operations/PROVIDER_AUTHORITY_LOCK.md`.

## What is proven without a provider

Fixture and staging evidence for ingestion, matching, grading and closing-line plumbing is in `provider-prerequisites-evidence.md`. What cannot be proven without a live provider: real-feed freshness, actual credit and object consumption, and CLV coverage on real closing lines.

The fixture and staging verdicts in that file are code-path evidence only. They are not provider readiness, live proof or acceptance under the readiness contract. Ingestion stays parked. There is no live CLV evidence, the CLV trust-feedback suite fails 6 of 9 and is unwired, and NHL overtime and shootout settlement stays blocked under Amendment A1.

## Smallest useful reactivation (when Griff opens the SGO gate)

| Setting | Value | Why |
|---|---|---|
| Provider | SGO Pro only (`PROVIDER_AUTHORITY_LOCK.md`) | Rookie has no Pinnacle, so no valid CLV |
| Leagues | `UNIT_TALK_INGESTOR_LEAGUES` = one league in season (for example `NBA`) | Smallest real feed that exercises props and game lines |
| Cadence | `UNIT_TALK_INGESTOR_OFFPEAK_POLL_MS=300000`, `UNIT_TALK_INGESTOR_PEAK_POLL_MS=300000` | One cycle every five minutes; at most 288 cycles a day |
| Pages per fetch | Code ceiling `MAX_SGO_PAGINATION_PAGES=100` at `SGO_EVENTS_PAGE_LIMIT=100` (`sgo-fetcher.ts`, `sgo-request-contract.ts`) | Upper bound per paginated fetch, not per cycle (see below) |
| Delivery | All four targets stay kill-switched; picks stay Track Only | Reactivation proves data, not delivery |
| Duration | Seven days, then stop and read the evidence | Enough for real closing lines on settled games |

## Usage bounds (corrected 2026-12-09)

These are four separate things. Only the first is known.

1. **Code upper bound (arithmetic, not a measurement).** One paginated fetch is capped at 100 pages x 100 objects = 10,000 objects. One fetch per five-minute cycle would give 12 x 10,000 = 120,000 objects an hour and 288 x 10,000 = 2,880,000 a day. A cycle actually makes at least two paginated fetches per league: `odds` (`fetchAndPairSGOProps`) and `results` (`fetchSGOResultsWithTelemetry`), both in `sgo-fetcher.ts`. It can also run finalized-event repolls (`runFinalizedRepollsForCycle`), which this plan has not bounded. So the per-cycle ceiling is at least 20,000 objects: at least 240,000 an hour and 5,760,000 a day before repolls, retries and key probes. That is close to the plan caps of 300,000 objects an hour and 7,000,000 a day (`PROVIDER_KNOWLEDGE_BASE.md` §1.2), not orders of magnitude below them. The 2026-12-08 version of this plan said "orders of magnitude under" those caps. That was wrong.
2. **Expected usage: unmeasured.** One in-season league likely returns far fewer than 100 pages per fetch, but nothing here measures it. The first real figure would come from `/v2/account/usage` early in a reactivation.
3. **Monitoring and stop-rule enforcement: not proven.** No code enforces an object or credit budget. `sgoUsage` is read each cycle, but nothing compares it to a threshold or halts ingestion. A daily read cannot enforce a 10%-of-daily-cap stop (700,000 objects), because the upper bound above could cross that in about three hours. A real stop rule needs a lower code ceiling or an automated budget check. Either one is a runtime change that this docs-only lane does not make or authorize.
4. **Actual cost and plan terms: Griff's decision, unverified.** SGO bills per event object returned. The price, and whether the caps are hard limits or overage charges, have not been checked against current SGO terms. This plan proposes no budget and does not claim the usage cost is zero.

## How usage would be observed

- Every ingestor cycle reads `sgoUsage` from `GET /v2/account/usage` (`ingestor-runner.ts`), and key selection probes the same endpoint before use (`sgo-key-manager.ts`). That is a read, not an enforced limit (point 3).
- During a reactivation, read hourly on the first day and at least daily after that: objects and credits used against limit, `ingestor.cycle` system runs, newest `provider_offers` and `game_results` timestamps, and grading `skipped_reasons`.
- Proposed stop conditions, enforced by a person until an automated check exists: usage passes 10% of any daily cap, a cycle fails closed three times in a row, or grading reports identity skips (`event_match_ambiguous`, `event_id_mismatch`) on real events.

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
