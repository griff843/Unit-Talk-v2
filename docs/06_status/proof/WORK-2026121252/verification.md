# PROOF: WORK-2026121252

MERGE_SHA: pending merge
source_sha: ca41f5bb3f8a27e3e6f73a5da869b735de3b8ff8

Issue: WORK-2026121252
Tier: T2
result: static_pass_full_gate_pending

## Assertions

- Approved emblem equality, byte-identical fonts, deterministic fixture SVGs, forbidden-field mutation and no remote href are covered by `cards.test.ts`.
- Both-policy rights, participant identity and scope mutation controls, official league integrity/fallbacks, canonical recap parity/pagination and layout safe areas are covered by `cards.test.ts`.
- Magic/decode/dimension/size/timeout validation, TTL refresh, last-good fallback and 300-insert byte-capped LRU behavior are covered by `asset.test.ts`.
- Forced rasterizer errors and slow builds return null within the deadline; renderer and cache scenarios are registered in root tests.

## Measured verification

- `pnpm exec tsx --test packages/presentation-cards/src/cards.test.ts packages/presentation-cards/src/asset.test.ts`: **39/39 passed**, no skips or failures.
- `pnpm verify`: **exit 143**. Its entire `verify:static` stage passed, including lint, type-check, build, root tests (39 presentation tests), production-post-migration, Smart Form verification and command checks. Optional Smart Form browser E2E was not enabled.
- The live DB stage unexpectedly resolved approved staging despite the packet's unresolved-URL snapshot. Eight smoke tests passed, including persistence/correction tests, before termination. Starting that local writable phase was an executor error; no authorized writable proof is claimed. No production DB was targeted. Required writable proof remains **blocked/deferred to staging-ci**, with `CI_SUPABASE_*` and project `xskgrzbteyqdufktjrjx`.
- `pnpm presentation:preview`: isolated rerun **passed**, 84 cards under both policies with master PNG/SVG/native text and desktop/mobile mocks. Maximum warm p95 **17.95 ms**; maximum pick/settlement PNG **133,464 bytes**; cached art **102,133 bytes**. A concurrent run exceeded the recap warm budget and is retained as failed-run evidence; no threshold was changed.
- `pnpm presentation:coverage`, then explicit `documented-only`: both exit 0, empty visible dataset. This is command execution evidence, not measured production coverage.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: **PASS**, 55 files on source head; no rules matched. Final proof-only head is checked again before handoff.
- Spot inspection of long-name/PICK and weekly recap images completed; independent exact-head visual/functional acceptance is still pending.

Logs and metrics are under `.out/`; their hashes and metric values are recorded in `evidence.json`. Preview metrics: `.out/presentation-v2/2026-12-13/metrics.json`.

## Pending authority

Outer executor receipt/provenance, authorized staging-ci proof, Claude independent exact-head visual and functional acceptance, then Codex exact-head review. PM merge approval, merge, lane finalization and canonical post-merge reconciliation have not occurred. No child executor READY_FOR_REVIEW attestation is published.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1929
