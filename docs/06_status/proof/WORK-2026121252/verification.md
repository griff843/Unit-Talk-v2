# PROOF: WORK-2026121252

MERGE_SHA: 2cee263fa9ea114d634253d557f0d86ed12f24c3
source_sha: 5857ad22a97fd77feb3d63023f23297844144680

Issue: WORK-2026121252
Tier: T2
pr_number: 1929
result: rework_static_pass_acceptance_pending

## ASSERTIONS:

- [x] Approved emblem equality, byte-identical fonts, deterministic fixture SVGs, forbidden-field mutation and no remote href are covered by `cards.test.ts`.
- [x] Both-policy rights, participant identity and scope mutation controls, official league integrity/fallbacks, canonical recap parity/pagination and layout safe areas are covered by `cards.test.ts`.
- [x] Magic/decode/dimension/size/timeout validation, TTL refresh, last-good fallback and 300-insert byte-capped LRU behavior are covered by `asset.test.ts`.
- [x] Forced rasterizer errors and slow builds return null within the deadline; renderer and cache scenarios are registered in root tests.

- [x] R1–R4 rework findings are fixed and covered by four named regression tests.
- [x] `pnpm type-check` and `pnpm test` pass at the verified head (inside `pnpm verify:static`).
- [x] Every public template, render/preview rasterizer, art admission/cache/league loader and coverage summary requires explicit validated `rightsPolicy`; missing/invalid values refuse before rendering or asset I/O. No package source accesses environment variables.

## EVIDENCE:

## Explicit-policy rework (current epoch)

Verified source: `5857ad22a97fd77feb3d63023f23297844144680`; immutable rework baseline: `eef3937a385f3c23e2fa18bcbb02109735a220a3`.
The subsequent proof commit changes only the named proof artifacts. The earlier acceptance below is historical, not acceptance of this head.

- `pnpm verify:static`: **PASS (exit 0)**, including lint, type-check, build, root tests (46 presentation tests), static post-migration checks, Smart Form verification and command checks. Optional Smart Form browser E2E was not enabled.
- `pnpm test:presentation-cards`: **46/46 passed**, zero failures/skips. Named regressions cover undefined parsing, invalid and omitted policies across every render/admission entry point, source environment access, and cross-policy render refusal. All existing rights/scope/participant and R1–R4 regressions pass.
- `pnpm presentation:preview`: **PASS**. 84 cards under both policies; max warm p95 5.99 ms; max pick/settlement PNG 133,456 bytes; art cache 102,133 bytes. Desktop/mobile mocks are included for every card. Budgets remain 500 ms and 250 KiB.
- The preview caller supplies bundled-font fontconfig; the package embeds bundled fonts without touching environment. Lane B owns AppEnv/`.env.example` registration and caller configuration wiring.
- Coverage requires `--rights-policy`; its pure summary is unit-tested with empty rows. No coverage command, DB suite, full `pnpm verify`, or standalone R-level command ran under R6.
- Fresh log/metrics hashes are in `evidence.json`. Claude independent exact-head visual/functional acceptance and the subsequent Codex review remain pending. No receipt or READY_FOR_REVIEW attestation is published by this executor.

## Previous independent acceptance (historical)

Claude independent exact-head acceptance, run in the lane worktree at `870802d118b38f4ec4d0ec2b8b48eaa6fae87156` (static only, per the PM interim rule; no live DB command). `pnpm verify:static` runs `pnpm lint`, `pnpm type-check` (`tsc -b tsconfig.json`), `pnpm build` and `pnpm test`.

```text
head=870802d118b38f4ec4d0ec2b8b48eaa6fae87156 dirty=0
pnpm verify:static          exit=0   (lint, pnpm type-check, build, pnpm test, smart-form verify, verify:commands)
pnpm test:presentation-cards exit=0  # tests 43  # pass 43  # fail 0  # skipped 0
pnpm presentation:preview   exit=0   cards=84 (owner-accepted + documented-only)
max warm p95  recap-weekly-no-art-2   10.84 ms   (budget 500 ms)
max pick/settlement PNG  pick-fde5860a-cached-art-1  133456 bytes (budget 256000)
art cache bytes 102133
```

Visual acceptance (Claude): Tatum and Adesanya with cached headshots and official league logos; Georgia with team logo and with the MATCHUP fallback; documented-only NCAAF typographic badge; Miami loss settlement; daily recap (−1.94u, −12.93%, 15.00u, layout-sample label); 8-leg parlay with a leg-count panel and no event association; long-name PICK fallback.

## Previous epoch verification (historical; not current-head proof)

Historical source: `ca41f5bb3f8a27e3e6f73a5da869b735de3b8ff8`. No phase validity is inherited.

- `pnpm exec tsx --test packages/presentation-cards/src/cards.test.ts packages/presentation-cards/src/asset.test.ts`: **39/39 passed**, no skips or failures.
- `pnpm verify`: **exit 143**. Its entire `verify:static` stage passed, including lint, type-check, build, root tests (39 presentation tests), production-post-migration, Smart Form verification and command checks. Optional Smart Form browser E2E was not enabled.
- The live DB stage unexpectedly resolved approved staging despite the packet's unresolved-URL snapshot. Eight smoke tests passed, including persistence/correction tests, before termination. Starting that local writable phase was an executor error; no authorized writable proof is claimed. No production DB was targeted. Required writable proof remains **blocked/deferred to staging-ci**, with `CI_SUPABASE_*` and project `xskgrzbteyqdufktjrjx`.
- `pnpm presentation:preview`: isolated rerun **passed**, 84 cards under both policies with master PNG/SVG/native text and desktop/mobile mocks. Maximum warm p95 **17.95 ms**; maximum pick/settlement PNG **133,464 bytes**; cached art **102,133 bytes**. A concurrent run exceeded the recap warm budget and is retained as failed-run evidence; no threshold was changed.
- `pnpm presentation:coverage`, then explicit `documented-only`: both exit 0, empty visible dataset. This is command execution evidence, not measured production coverage.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: **PASS**, 55 files on source head; no rules matched. Final proof-only head is checked again before handoff.
- Spot inspection of long-name/PICK and weekly recap images completed; independent exact-head visual/functional acceptance is still pending.

Logs and metrics are under `.out/`; their hashes and metric values are recorded in `evidence.json`. Preview metrics: `.out/presentation-v2/2026-12-13/metrics.json`.

## Verification incident

An unplanned full `pnpm verify` in attempt 3 ran `test:db` (apps/api/src/database-smoke.test.ts) against the staging project xskgrzbteyqdufktjrjx through the worktree's hard-linked local.env. Tests 1–8 completed and the run was terminated during test 9. No proof is claimed from it; staging is being checked read-only under PM direction.

## Previous R1–R6 rework verification (historical)

R1–R4 correct the parlay event association, recap market labels, synthetic opponent consistency, and matchup alignment/accent. Four named regression tests cover these findings. `pr_number` is 1929 in `evidence.json`; routing provenance remains wrapper-owned.

The binding R6 ruling permits only `pnpm verify:static`, `pnpm test:presentation-cards` and `pnpm presentation:preview`. No full verification, live DB suite or coverage command is run in this epoch. The standalone R-level check is deferred under the same command allowlist; its prior-epoch PASS does not prove this head.

Verified source: `c6477a2bde6f7924b09c090ec852a412b39ac263`. The subsequent evidence commit changes only the named proof files.

- `pnpm verify:static`: **PASS (exit 0)**; lint, type-check, build, root tests (43 presentation tests), Smart Form and command checks passed. Optional Smart Form browser E2E was not enabled.
- `pnpm test:presentation-cards`: **43/43 passed**, zero failures or skips.
- `pnpm presentation:preview`: **PASS**, 84 cards under both policies, with master PNG/SVG/native text and desktop/mobile mocks. Maximum warm p95 **25.66 ms** (budget 500 ms); largest pick/settlement PNG **133,456 bytes** (budget 256,000 bytes); cached art **102,133 bytes**.
- Executor spot inspection: 8-leg parlay mobile, long-team/PICK fallback, and daily recap master images. Parlay has a leg-count panel without inherited NBA/teams/art; recap rows have source market labels; matchup labels and gold accent are aligned. This does not replace Claude's independent exact-head acceptance.

Fresh logs and metrics are hashed in `evidence.json`. The full gate and standalone R-level check remain unverified on this head under R6; no full-green-gate claim is made.

## Pending authority

Outer executor receipt/provenance, authorized staging-ci proof, Claude independent exact-head visual and functional acceptance, then Codex exact-head review. PM merge approval, merge, lane finalization and canonical post-merge reconciliation have not occurred. No child executor READY_FOR_REVIEW attestation is published.

## Merge SHA Binding

Merge SHA: `2cee263fa9ea114d634253d557f0d86ed12f24c3`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1929
