# Diff summary: WORK-2026121563

Source commit: a845f541eed20d50b6bb1446603682a005365b6e

- Same-line closing implied probability minus pick implied probability, including +7.3756% for +120 closing at -112. Moved lines preserve result, profit and evidence without CLV.
- Trust uses real grading. Ten usable positive or negative results shift trust in the expected direction. Nine usable plus five unavailable produce no adjustment.
- Isolated mutations to rules 1, 4, 5, 8, 10 and 12 each failed a named test after its unmodified control passed. See evidence.json.
- Fresh and upgraded disposable database suites each passed 23/23 SGO journey checks and 8/8 live closing-price checks. Shared staging follows an approved merge.

## Verification

See verification.md and evidence.json for the measured results.

```
.ops/sync/WORK-2026121563.yml                      | 1053 ++++++++++++++++++++
 .ops/work/WORK-2026121563.md                       |  208 ++++
 apps/api/src/alert-query-service.test.ts           |    2 +-
 apps/api/src/clv-feedback.test.ts                  |   60 +-
 apps/api/src/clv-service.test.ts                   |  204 +++-
 apps/api/src/clv-service.ts                        |  128 ++-
 apps/api/src/grading-service.test.ts               |   61 +-
 apps/api/src/model-performance-service.test.ts     |    2 +-
 apps/api/src/promotion-edge-integration.test.ts    |    6 +-
 apps/api/src/server.test.ts                        |    2 +-
 apps/api/src/settlement-service.test.ts            |   30 +-
 apps/api/src/settlement-service.ts                 |   22 +-
 ...-proof-utv2-1137-settlement-corrections.test.ts |    4 +-
 .../t1-proof-utv2-1907-capper-attribution.test.ts  |    2 +-
 apps/command-center/src/lib/data/analytics.test.ts |    2 +-
 docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md      |    4 +-
 .../T1_CLV_CLOSING_LINE_WIRING_CONTRACT.md         |    9 +-
 .../T2_CLV_SETTLEMENT_WIRING_CONTRACT.md           |    4 +-
 docs/06_status/lanes/WORK-2026121563.json          |   67 ++
 .../proof/WORK-2026121563/diff-summary.md          |   12 +
 .../proof/WORK-2026121563/verification.md          |   28 +
 packages/db/src/closing-price.ts                   |   33 +-
 packages/db/src/market-family-trust-repository.ts  |   12 +-
 scripts/mlb-clv-resettlement.ts                    |  342 +------
 scripts/ops/learning-ledger.ts                     |    7 +-
 scripts/ops/track-only/sgo-journey-proof.ts        |    7 +-
 .../sgo-journey-staging.t1-proof.test.ts           |   36 +-
 scripts/portfolio-review.ts                        |   12 +-
 scripts/roi-by-sport.test.ts                       |    2 +-
 scripts/scoring-provenance.ts                      |   17 +-
 30 files changed, 1901 insertions(+), 477 deletions(-)
```

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1995
