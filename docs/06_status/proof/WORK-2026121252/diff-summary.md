# Diff summary: WORK-2026121252

Adds a standalone renderer package; delivery integration and activation remain future work.

| File                                                                    | Change                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/presentation-cards/src/**`                                    | Deterministic pick, settlement, recap, capper and leaderboard templates; canonical display values and accessible text; font advances; rights and identity gates; validated local assets; bounded sharp rasterization and LRU caches; 39 focused scenarios. |
| `packages/presentation-cards/assets/**`, `fonts/**`                     | Approved reference fixtures, ten official league marks and manifest, byte-identical Barlow fonts and OFL license.                                                                                                                                          |
| `packages/presentation-cards/package.json`, `tsconfig.json`             | Workspace package and project build configuration.                                                                                                                                                                                                         |
| `scripts/presentation/preview.ts`                                       | Both-policy fixture matrix, desktop/mobile mocks, performance and size metrics.                                                                                                                                                                            |
| `scripts/presentation/coverage.ts`                                      | Read-only participant artwork coverage by sport and participant type.                                                                                                                                                                                      |
| `package.json`, `pnpm-lock.yaml`, root `tsconfig.json`                  | Register package tests, preview/coverage scripts, sharp dependency and build reference.                                                                                                                                                                    |
| `docs/discord/premium_presentation_v2.md`, existing embed spec pointers | Template catalogue, policy, fallback and canonical metric rules.                                                                                                                                                                                           |
| Required proof bundle                                                   | Measured executor verification and explicit pending acceptance/DB gates. Model routing is wrapper-owned provenance.                                                                                                                                        |

Source code commit: `ca41f5bb3` (full SHA in evidence.json). Lane-start bookkeeping already existed; this executor did not manually alter it.

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1929
