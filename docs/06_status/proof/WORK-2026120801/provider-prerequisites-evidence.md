# WORK-2026120801 — Provider prerequisites: fixture and staging evidence

MERGE_SHA: pending merge

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1897
Execution SHA: 7efb23b4d78e01f8af06a220022d031c6bf58a80

Anchor: `7efb23b4d78e01f8af06a220022d031c6bf58a80` is the lane head admitted by `ops:lane-start`. Only proof-path commits follow it. The measurements below were taken on the baseline `main` `6594c29336e5c35736223a2b206251351c1652a8` and are not re-measured at the anchor.

Measured 2026-12-08 against `main` `6594c29336e5c35736223a2b206251351c1652a8`, Node 22.23.5, with SGO parked and no provider key. Offline suites were run with `tsx --test` from the repository root. Staging evidence is CI run [47990273552](https://github.com/griff843/Unit-Talk-v2/actions/runs/47990273552), job `Writable DB proof (staging only)` (147220572588, success), on the same SHA. The disposable-database pilot passed on the same SHA in run [47990273540](https://github.com/griff843/Unit-Talk-v2/actions/runs/47990273540) (fresh, upgrade, mutation and cancellation legs).

The exit evidence each row is held to is `docs/mission/plan.md` §5.

## Summary

| Prerequisite | Offline fixtures | Staging (CI, same SHA) | Verdict |
|---|---|---|---|
| Provider ingestion | 206/206 pass | `sgo-journey-staging` 7/7, `provider-offer-reader-live` 2/2, `raw-payload-archive`, `bounded-dedup` pass | Met, with the plan in `minimal-provider-plan.md` |
| Event and result matching | 51/51 pass, 1 todo; manual path 177/177 pass | Fallback-event gate (UTV2-1842) and `odds-api-scores-staging` 10/10 pass | Met; one todo named below |
| Automated grading | 187/187 pass, all five market families | Real grading pass settles in `sgo-journey-staging` and `odds-api-scores-staging` | Met |
| Closing-line capture and CLV | `clv-service` + `closing-line-recovery` 56/56 pass | Partition-bounded offer reads (WORK-2026120302) pass | Plumbing met; CLV trust feedback suite is stale and unwired (gap 1) |

## 1. Provider ingestion

Suites (all in `apps/ingestor/src/`): `ingestor`, `ingest-fail-closed`, `ingest-league-timeout`, `ingest-odds-api`, `provider-ingestion-policy`, `provider-offer-replay`, `provider-quarantine`, `sgo-request-contract`, `sgo-player-prop-scope`, `odds-api-scores-parser`, `player-prop-ingest`, `circuit-breaker`, `staleness`, `raw-provider-payload-archive`, `archive-payload-guard`.

Result: 206 tests, 206 pass, 0 fail, 0 skipped.

Covers normalization of recorded SGO and Odds API payloads, the request contract, fail-closed handling of provider and DB errors, per-league timeouts, quarantine, the circuit breaker, staleness and the raw payload archive. On staging the SGO journey proof writes through the real resolver, grades and settles a namespaced fixture pick and asserts zero delivery.

## 2. Event and result matching

Suites: `apps/ingestor/src/entity-resolver`, `results-resolver`, `odds-api-scores-resolver` (52 tests: 51 pass, 1 todo). Manual `eventId: null` path: `apps/api/src/t1-proof-utv2-1842-fallback-event-gate` and `smart-form-validation` (192 tests: 177 pass, 15 skipped offline because they are live-DB cases; the same file passes on staging in the CI job above).

Ambiguity fails closed: `event_match_ambiguous`, `event_id_mismatch` and `event_name_mismatch` are identity skip reasons in `grading-service.ts`, and the staging proof asserts an incomplete result is refused rather than guessed.

Todo: `odds-api-scores-resolver` test 14c ("every map entry resolves to an existing canonical team") waits on a read-only catalog export from production participants. It is test debt inside Odds API Amendment A1 scope, not a matching defect.

## 3. Automated grading

Suites: `apps/api/src/grading-service`, `grading-cron`. Result: 187 tests, 187 pass.

All five gradeable families in `GradeableMarketFamily` are exercised (player prop, team total, game total, moneyline, spread). Skips are classified in `skipped_reasons` (identity, data-dependent, `unsupported_market_family`, `manual_player_unverified_identity`), never silent. `grading-cron` must run from the repository root because its readiness cases import `./scripts/ops/readiness-refresh.ts` by relative path; run from `apps/api/src` they fail with a module-resolution error, not a grading defect.

## 4. Closing-line capture and CLV

Suites: `apps/api/src/clv-service`, `closing-line-recovery-service` (56 tests, 56 pass). `clv-service` includes WORK-2026110802: a manual player pick never receives CLV, with a control proving the same pick with provenance does.

Live-only, skipped or refused offline as expected: `t1-proof-utv2-750-clv`, `t1-proof-utv2-754-provenance-clv` (skip without a service-role key), `t1-proof-utv2-720-historical-clv` (exits on missing credentials; it is not in any test command), and the two `markClosingLines` partition proofs in `apps/ingestor` (UTV2-1315, UTV2-1366, skip). The staging job proves the bounded, partition-pruned offer read that grading's CLV diagnostic uses.

## Gaps found

1. **`apps/api/src/clv-feedback.test.ts` fails 6 of 9 on `main`** and nobody sees it, because the file is in no test command. It is on the executable-wiring debt ledger (`docs/05_operations/executable-wiring-baseline.json`, UTV2-1636, expiry 2026-10-31, note "Green and deterministic when run directly"), and that note is now wrong. Cause: `computeClvTrustAdjustment` keys on the persisted `capper_id` (UTV2-1907 capper attribution), while the test seeds picks without `capper_id` and passes a source (`'smart-form'`) as the capper, so every sample is filtered out and the result is `null`. The production code is behaving as intended; the test is stale. Fix: seed `capper_id` and pass a capper identity, then wire the file into the api test command. That touches `apps/api/src/**` and `package.json`, so it needs its own runtime lane.
2. **`closing-line-recovery-service.test.ts` is green but also unwired** (same ledger entry). Wiring it belongs with gap 1.
3. **No live CLV evidence exists** while SGO is parked. The readiness contract's CLV coverage dimension (`pick_offer_snapshots` `closing_for_clv`) can only be measured after reactivation. Nothing here claims CLV on any pick.
4. **NHL overtime and shootout settlement from the Odds API stays blocked** by Amendment A1 until verified against a real example.

## Reproduce

```bash
git checkout 6594c29336e5c35736223a2b206251351c1652a8 && pnpm install --frozen-lockfile
I=apps/ingestor/src; A=apps/api/src
npx tsx --test $I/ingestor.test.ts $I/ingest-fail-closed.test.ts $I/ingest-league-timeout.test.ts $I/provider-ingestion-policy.test.ts $I/provider-offer-replay.test.ts $I/provider-quarantine.test.ts $I/sgo-request-contract.test.ts $I/sgo-player-prop-scope.test.ts $I/odds-api-scores-parser.test.ts $I/player-prop-ingest.test.ts $I/circuit-breaker.test.ts $I/staleness.test.ts $I/raw-provider-payload-archive.test.ts $I/archive-payload-guard.test.ts $I/ingest-odds-api.test.ts
npx tsx --test $I/entity-resolver.test.ts $I/results-resolver.test.ts $I/odds-api-scores-resolver.test.ts
npx tsx --test $A/t1-proof-utv2-1842-fallback-event-gate.test.ts $A/smart-form-validation.test.ts
npx tsx --test $A/grading-service.test.ts $A/grading-cron.test.ts
npx tsx --test $A/clv-service.test.ts $A/closing-line-recovery-service.test.ts
npx tsx --test $A/clv-feedback.test.ts   # gap 1: 3 pass, 6 fail
```
