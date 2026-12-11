# PROOF: WORK-2026120801 — provider prerequisites fixture evidence and bounded provider plan

MERGE_SHA: pending merge

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1897
Execution SHA: 7efb23b4d78e01f8af06a220022d031c6bf58a80

Anchor: `7efb23b4d78e01f8af06a220022d031c6bf58a80` is the lane head admitted by `ops:lane-start`. Only proof-path commits follow it.

## Verification

Tier T3, docs only. No code, test, workflow, policy, key or environment change. This file records what was run. It is executor-reported and is not an independent verdict, a runtime proof or readiness acceptance.

Measured baseline (unchanged): `main` `6594c29336e5c35736223a2b206251351c1652a8`, 2026-12-08, recorded in `provider-prerequisites-evidence.md`.

Re-run at the anchor `7efb23b4d78e01f8af06a220022d031c6bf58a80`, 2026-12-09, from the repository root, Node 22, with the same commands as that file's "Reproduce" section. The counts are identical to the baseline:

| Suite group | Tests | Pass | Fail | Skipped | Todo |
|---|---|---|---|---|---|
| Ingestion (15 files, `apps/ingestor/src`) | 206 | 206 | 0 | 0 | 0 |
| Matching (entity, results, Odds API scores resolvers) | 52 | 51 | 0 | 0 | 1 |
| Manual `eventId: null` path (UTV2-1842 gate, smart-form validation) | 192 | 177 | 0 | 15 live-DB | 0 |
| Grading (`grading-service`, `grading-cron`) | 187 | 187 | 0 | 0 | 0 |
| CLV plumbing (`clv-service`, `closing-line-recovery-service`) | 56 | 56 | 0 | 0 | 0 |
| CLV trust feedback (`clv-feedback`), unwired | 9 | 3 | **6** | 0 | 0 |

Named failures and gaps, carried forward unchanged:

- `apps/api/src/clv-feedback.test.ts` fails 6 of 9 and is in no test command. Its fixture uses intake-channel identity while `computeClvTrustAdjustment` requires the canonical capper (changed in UTV2-1907, #1581). UTV2-1636 wiring debt, expired 2026-10-31.
- `apps/api/src/closing-line-recovery-service.test.ts` passes but is also unwired (same ledger entry).
- No live CLV evidence while ingestion is parked. NHL overtime and shootout settlement stays blocked under Amendment A1.
- Staging and disposable-database evidence is CI on the baseline (runs 47990273552, 47990273540). It does not establish promotion or readiness.

Correction 2026-12-09 (PM comment 7540371937): `minimal-provider-plan.md` no longer claims usage "orders of magnitude under" the SGO caps. It now separates the code upper bound (at least 240,000 objects an hour and 5,760,000 a day), unmeasured expected usage, unenforced stop rules, and unverified plan terms.

Correction 2026-12-11 (PM comment 7638765638): `minimal-provider-plan.md` now uses SGO's published defaults (3,000,000 objects/day, 300,000/hour, 50,000 requests/hour, account limits may differ) instead of the 7,000,000/day figure, names the cadence variable that actually applies (`UNIT_TALK_INGESTOR_POLL_MS`), and lists the enforced budget (WORK-2026121119, renamed from WORK-2026121005 per #1906), smaller coverage, adaptive cadence and account terms as required before any activation decision. No code or test count changed.

CI note: on `edeedd16c7995a4c2149bef1fa19f4732882c647`, `verify` attempt 1 failed `scripts/ops/verify-semaphore.test.ts:612` (SIGTERM slot release), a recurrence of the race that frozen #1495 targets. Attempt 2 failed on a receipt-binding mismatch (requested suffix -2, published -1). Neither attempt is green. That is recorded against #1495's existing architecture review, not a new lane.

ASSERTIONS:

- [x] Evidence for the four prerequisites is recorded against one `main` SHA with pass/fail/skip counts.
- [x] Failing and unwired suites are reported, not hidden.
- [x] The bounded provider plan states quota bounds, observation, stop rules and rollback, and leaves activation and spend to Griff.
- [x] No code, test, workflow, check, policy, provider key or environment change.

EVIDENCE:

```
anchor 7efb23b4d78e01f8af06a220022d031c6bf58a80
ingestion     tests 206 pass 206 fail 0
matching      tests 52  pass 51  fail 0 todo 1
manual        tests 192 pass 177 fail 0 skipped 15
grading       tests 187 pass 187 fail 0
clv           tests 56  pass 56  fail 0
clv-feedback  tests 9   pass 3   fail 6
```
