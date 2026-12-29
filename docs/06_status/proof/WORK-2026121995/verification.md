# PROOF: WORK-2026121995

MERGE_SHA: b49f8b36f7b44590ee8f3d5245221794bc4ce835

Issue: WORK-2026121995
Tier: T2

## ASSERTIONS:

- [x] All three eligible repeats used the complete cache at the measured HEAD.
- [x] Missing setup stopped both baseline commands without issuing a token or writing a cache.
- [x] T1, T3, tracker behavior, invalid orders and stale or incomplete caches have regression coverage.

## EVIDENCE:

[Hosted CI](https://github.com/griff843/Unit-Talk-v2/actions/runs/50588511730) passed on 62c09634de6aec91d92248ea271a27700f566689. Any subsequent head requires its own CI.

## Verification

Source `966af4b2b883a6b7ce5fb9ea300de5e86740c859`. Ubuntu, Node 22.24.0, pnpm 10.29.3.

- `pnpm exec tsx --test scripts/ops/preflight.test.ts` passed all 96 tests.
- `pnpm exec eslint scripts/ops/preflight.ts scripts/ops/preflight.test.ts` passed.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` passed with seven files on the source revision and eight with evidence and no matching rules.
- `pnpm verify` passed its static stage including `pnpm type-check` and `pnpm test`. Exit 1 at the staging guard with a local CI fixture. No staging access. Hosted checks must pass at the final PR head.

## Measurements

The benchmark used candidate 78d3d308b. The only subsequent source change restored formatting around the token write after the initial full test run failed its assertion “preflight.ts runs the delegation check before it removes or writes the preflight token”. All 21 tests in scripts/ops/delegation-state.test.ts passed after that change.

All runs used the same clean disposable checkout at `e73ff22e5679d7ad1d8ccf7439962d99ac8db52e`. The candidate CLI was invoked by absolute path from the source checkout so the measured Git HEAD and cache location stayed fixed. The shell variable CANDIDATE denotes the absolute source checkout. Timings include process startup.

```bash
args=(WORK-2026121995 --tier T2 --branch codex/work-2026121995-preflight-measure
  --files .ops/work/WORK-2026121995.md --files scripts/ops/preflight.ts
  --files scripts/ops/preflight.test.ts --files 'docs/06_status/proof/WORK-2026121995/**')
pnpm ops:preflight "${args[@]}" --refresh
pnpm exec tsx "$CANDIDATE/scripts/ops/preflight.ts" "${args[@]}" --refresh
pnpm exec tsx "$CANDIDATE/scripts/ops/preflight.ts" "${args[@]}" --refresh --fast
```

| Scenario | Seconds | Checks |
| --- | --- | --- |
| Missing env, original | 389.54, 327.19, 320.48 | INFRA 35, PE1 infra_error, PX1 fail, PB1 and PB2 pass |
| Missing env, candidate | 8.15, 8.06, 8.05 | INFRA 35, PE1 infra_error, PX1 fail, PB1 and PB2 skip due to PE1 |
| Valid env, candidate full | 345.50 | PASS 39, PB1 and PB2 pass, cache hit false |
| Valid env, candidate fast | 9.96, 9.77, 9.88 | PASS 39 each, PB1 and PB2 skip, cache hit true |

An earlier candidate counted prose as a duplicate field and fell back to full checks (325.79s on repeat). A regression test now covers that case. The table uses the corrected code.

The first two rows had neither local.env nor .env. No token or baseline cache was written. The last two rows used the same valid environment. These scenarios are separate. Neither measures a faster first admission.

## Merge SHA Binding

Merge SHA: `b49f8b36f7b44590ee8f3d5245221794bc4ce835`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1989
