# Diff summary: WORK-2026121527

Verified source commit: `f75cb083bda00be067cbc0e6e2854e67a219a9b6` (tree `c753d28c56500009207c8613c9ccc1f9d1c6498e`), on main `a2e83080d80045bbd2242137e780d1347bb719ff`.

A full slate no longer crashes the ingestor, and odds history is saved less often for far-off games (WORK-2026121528's storage half, folded in). The collector's memory limit goes from 256 MB to 512 MB in the two deploy files. That takes effect only at a deploy, which needs Griff.

## Commits

`git log --oneline a2e83080d..f75cb083b`, oldest last:

| Commit | What | Patch, sha256 |
|---|---|---|
| `f75cb083b` | the copy warning keeps its original words | `WORK-2026121527-warning-text.patch`, `eda5ebfaaa073c2c4184cb07c724a960216926fcc2d4d9f55d3cf7772b8b7d03` |
| `871655cc7` | a test stops leaving an unreleased temp folder behind | `WORK-2026121527-temp-folder.patch`, `8dd6ec960f60f807b11992427dbcfc28c834390a140550df4190300481cc63f0` |
| `a9b281a04` | a game whose skipped prices cannot be copied keeps its current offers, and the hold is raised as a partial failure | `WORK-2026121527-copy-failure-v2.patch`, `a2720c1d46ad117b157617cceeb66821bbde3dfc7d8ced6dac98e46019c39fc7` |
| `99cdae02e` | the collector gets 512 MB | `WORK-2026121527-memory-limit.patch`, `eaa211cb9e9b547e2afef0234c3f1a3b936663e471662a19eb4f774c07f9d44f` |
| `20264b079` | live test for full slates | `WORK-2026121527-live-test.patch`, `f69446bcb262cdb95b7836bc1acac12e858be3c5335f0a6bf15820eb11113742` |
| `7062c42dc` | live tests for saving prices less often | `WORK-2026121528-live-tests.patch`, `e5f939c86e147a518482261e3875038d5f37e10277bb09d83a7156f1a6bbf7d1` |
| `0e8dc3242` | prices are saved less often | `WORK-2026121528.patch`, `645d992542c7251db151e59d2fa6e0e95f929acf3769324d5e3366b259273a5c` |
| `28b034108` | full slates stop crashing the collector | `WORK-2026121527-on-2000-limit.patch`, `4fc78810aa69a498ce76701f7086635a9638dbaca5c35f45f041141d8ed58055`, applied with `--exclude=scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts` as the order says |
| `bb921bbb1`, `472576653` | lane manifest and order | |

The last three code commits were each checked byte for byte against their patch (`cmp`) before they were pushed. Their approvals: the copy-failure v2 and temp-folder patches in `APPROVED-1566-merge-and-1527-fix-RECORD.md`, the warning-text patch by Griff on 2026-12-17 ("yes approve the warning fix"), relayed by the PM.

## Files changed

Scope of the figures: code, tests, deploy files and the two operations documents, excluding `docs/06_status/**` and `.ops/**`. Command: `git diff --stat a2e83080d f75cb083b -- apps packages scripts deploy package.json docs/05_operations`.

```text
 apps/api/src/market-universe-materializer.test.ts  |   5 +-
 apps/api/src/pick-asset-resolver.test.ts           |   6 +
 .../t1-proof-utv2-1886-settlement-batch.test.ts    |   1 +
 apps/ingestor/src/dry-run-repositories.ts          |  22 +
 apps/ingestor/src/entity-resolver.test.ts          | 125 +++-
 apps/ingestor/src/entity-resolver.ts               | 104 +--
 apps/ingestor/src/index.ts                         |  14 +-
 apps/ingestor/src/ingest-league.ts                 | 211 ++++--
 apps/ingestor/src/ingestor-loop-resilience.test.ts | 322 +++++++-
 apps/ingestor/src/ingestor-runner.ts               | 164 +++--
 apps/ingestor/src/ingestor.test.ts                 |  58 +-
 apps/ingestor/src/odds-api-scores-resolver.test.ts |   4 +
 apps/ingestor/src/odds-history-schedule.test.ts    | 819 +++++++++++++++++++++
 apps/ingestor/src/odds-history-schedule.ts         | 304 ++++++++
 apps/ingestor/src/raw-payload-collector.test.ts    | 325 ++++++++
 apps/ingestor/src/raw-payload-collector.ts         | 174 +++++
 apps/ingestor/src/raw-provider-payload-archive.ts  | 166 +++--
 apps/ingestor/src/results-resolver.test.ts         | 284 ++++++-
 apps/ingestor/src/results-resolver.ts              | 679 +++++++++++------
 apps/ingestor/src/sgo-budget-store.ts              |  29 +-
 apps/ingestor/src/sgo-fetcher.ts                   |  89 ++-
 apps/ingestor/src/sgo-usage-budget.test.ts         | 203 +++++
 ...oof-work-2026121528-skipped-prices-live.test.ts | 166 +++++
 apps/ingestor/src/write-surface.ts                 |   7 +
 deploy/production/docker-compose.yml               |   2 +-
 deploy/production/topology-spec.yml                |   4 +-
 docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md      |   1 +
 docs/05_operations/db-writer-classification.json   |   5 +
 package.json                                       |   4 +-
 packages/db/src/grade-result-repository.test.ts    | 231 ++++++
 packages/db/src/provider-offer-repository.test.ts  | 307 ++++----
 packages/db/src/repositories.ts                    |  54 +-
 packages/db/src/runtime-repositories.ts            | 531 ++++++++++---
 scripts/ci/ephemeral-db/baseline.json              |   3 +-
 scripts/ci/ephemeral-db/ephemeral-proof.test.ts    |   2 +-
 35 files changed, 4645 insertions(+), 780 deletions(-)
```

No migration, no schema change, no workflow change. `package.json` only adds test files to two test lists:
- `test:t1-proof:live`: `apps/ingestor/src/t1-proof-work-2026121528-skipped-prices-live.test.ts`;
- `test:apps-rest`: `apps/ingestor/src/odds-history-schedule.test.ts`, `apps/ingestor/src/raw-payload-collector.test.ts` and `packages/db/src/grade-result-repository.test.ts`.

## SHA Binding

Verified source commit: `f75cb083bda00be067cbc0e6e2854e67a219a9b6`
Merge SHA: 6fc5acada3efef9530f7a5a728ea2eab0aba49cd
PR: https://github.com/griff843/Unit-Talk-v2/pull/1966
