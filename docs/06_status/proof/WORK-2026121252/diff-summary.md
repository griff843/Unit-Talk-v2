# Diff summary: WORK-2026121252

Adds a standalone renderer package; delivery integration and activation remain future work.

| File                                                                    | Change                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/presentation-cards/src/**`                                    | Deterministic pick, settlement, recap, capper and leaderboard templates; canonical display values and accessible text; font advances; rights and identity gates; validated local assets; bounded sharp rasterization and LRU caches; 46 focused scenarios. |
| `packages/presentation-cards/assets/**`, `fonts/**`                     | Approved reference fixtures, ten official league marks and manifest, byte-identical Barlow fonts and OFL license.                                                                                                                                          |
| `packages/presentation-cards/package.json`, `tsconfig.json`             | Workspace package and project build configuration.                                                                                                                                                                                                         |
| `scripts/presentation/preview.ts`                                       | Both-policy fixture matrix, desktop/mobile mocks, performance and size metrics.                                                                                                                                                                            |
| `scripts/presentation/coverage.ts`                                      | Read-only participant artwork coverage by sport and participant type.                                                                                                                                                                                      |
| `package.json`, `pnpm-lock.yaml`, root `tsconfig.json`                  | Register package tests, preview/coverage scripts, sharp dependency and build reference.                                                                                                                                                                    |
| `docs/discord/premium_presentation_v2.md`, existing embed spec pointers | Template catalogue, policy, fallback and canonical metric rules.                                                                                                                                                                                           |
| Required proof bundle                                                   | Measured executor verification and explicit pending acceptance/DB gates. Model routing is wrapper-owned provenance.                                                                                                                                        |

Source code commit: `5857ad22a97fd77feb3d63023f23297844144680` (full SHA in evidence.json). Lane-start bookkeeping already existed; this executor did not manually alter it.

## SHA Binding

Merge SHA: 2cee263fa9ea114d634253d557f0d86ed12f24c3
PR: https://github.com/griff843/Unit-Talk-v2/pull/1929

## Rework changes

R1: optional away/home; parlay leg-count panel suppresses inherited event, league and artwork in SVG/native text. R2: source daily market labels; absent markets omit their segment. R3: consistent NCAAF and tennis synthetic opponents. R4: matchup header/badge baseline, side-label alignment and gold panel accents. Four named regressions raise focused coverage from 39 to 43 tests. R5: exact incident wording and PR 1929 schema identity recorded. R6: only the three permitted verification commands ran; DB, coverage, full verify and standalone R-level proof remain deferred.

## Explicit-policy rework

Removed import-time policy/environment access. All templates, render/preview rasterizers and art admission/cache/league loaders require a validated explicit `rightsPolicy`; the render wrapper refuses missing/invalid or mismatched policies with null. Coverage requires a CLI policy before DB-client creation and passes it to the pure summary. Preview passes both policies explicitly and owns fontconfig configuration. Lane B owns AppEnv and `.env.example` wiring. Four policy regression tests replace the obsolete environment-startup test; total coverage is 46 tests. Earlier R1–R5 fixes and incident wording are retained. R6 remains binding; exact-head independent acceptance is pending.
