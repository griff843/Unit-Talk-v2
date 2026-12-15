# PROOF: WORK-2026121501

MERGE_SHA: bcaeede71d124cc06d95e02b39397a35bf22c23a

Issue: WORK-2026121501
Tier: T2
Lane type: data-canonical
Branch: claude/work-2026121501-sgo-historical-lines
Verified source SHA: 36dad3895b4aedd0cdc19ebd54de766f99c1e007
result: pass

## Summary

Fixes the two SGO pricing defects recorded in #1936. Historical open and close prices for totals and spreads keep their own line or are not written; opening is decided by the provider's explicit open, and backfill never infers one.

## ASSERTIONS:

- [x] Historical total, current 212.5 / open 210.5 / close 213.5: exactly one `is_opening` row (pinnacle `:open`, line 210.5) and one `is_closing` row (213.5). Test: `#1936 historical backfill marks exactly one opener per market`. Pre-fix code: 3 openers.
- [x] A total without its historical line writes no open/close row; a missing open line drops only the open row. Tests: `#1936 a total without its historical line…`, `#1936 a missing open line…`.
- [x] Spreads use only `openSpread`/`closeSpread`; totals never borrow the spread field. Tests: `#1936 spreads require…`, `#1936 resolveHistoricalLine…`.
- [x] Moneyline open/close prices are kept with a null line. Test: `#1936 moneylines keep…`.
- [x] Backfill without an explicit open infers no opener; replay keeps one opener. Tests: `#1936 historical backfill without any explicit open…`, `#1936 replaying…`.
- [x] `findOpeningLine` (CLV opening-line fallback input) returns 210.5, and no consensus backfill opener exists. Test: `#1936 the opening-line lookup…`.
- [x] Live ingest: explicit open suppresses first-seen for its combination; consensus first-seen still applies and has no `:open` key; no close row is an opener. Test: `#1936 live ingest keeps first-seen…`.

## EVIDENCE:

```text
$ npx tsx --test --test-name-pattern="#1936" apps/ingestor/src/ingestor.test.ts
# pass 12
# fail 0

Mutation: ingest-league.ts reverted to origin/main
not ok 1 - #1936 historical backfill marks exactly one opener per market: the explicit provider open
    expected 1 opener, saw 3: sgo:evt-1936:points-all-game-ou:all:212.5:2026-04-20T02:00:00.000Z, sgo:evt-1936:points-all-game-ou:all:212.5:2026-04-20T02:00:00.000Z:pinnacle, sgo:evt-1936:points-all-game-ou:all:210.5:2026-04-20T02:00:00.000Z:pinnacle:open
not ok 2 - #1936 historical backfill without any explicit open infers no opener
not ok 3 - #1936 replaying the same historical backfill keeps exactly one opener
not ok 4 - #1936 the opening-line lookup (CLV fallback input) returns the provider open line
not ok 5 - #1936 live ingest keeps first-seen opening only where no explicit open exists

Mutation: sgo-fetcher.ts reverted to origin/main
not ok 2 - #1936 a total without its historical line is not written as open or close
not ok 3 - #1936 a missing open line drops only the open row; the close row with its own line survives
not ok 4 - #1936 spreads require openSpread/closeSpread and ignore the over/under fields
(moneyline and historical-totals-with-lines tests pass on old code, as expected: those paths were not defective)
```

## Verification

Run as a non-root user in the lane worktree on the source SHA (Linux, cloud), with no database credentials in the environment:

```text
pnpm verify        verify:static exit 0 (env:check, lint, type-check, build, all unit suites:
                   pass 8957, fail 0, skipped 17; migration checks clean)
                   test:live-db: 6 t1-proof-atomicity steps fail with "SUPABASE_SERVICE_ROLE_KEY required".
                   Live-DB suites run only in CI against the per-PR ephemeral DB / staging-ci
                   environment; this lane changes no DB code path.
pnpm type-check    exit 0
pnpm lint          exit 0
pnpm test          exit 0   126 suites: pass 8694, fail 0, skipped 17, todo 1
(apps/ingestor package suite: 187 pass, 4 skipped)

$ tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 9
Rules matched: ingestor-provider
```

The PR's required CI (including the ephemeral DB proof) runs on the PR head.

## Runtime Verification

Read-only query on hosted staging `xskgrzbteyqdufktjrjx` (not production), 2026-12-15T16:26:54Z: `provider_offer_history` SGO rows in the last 60 days = 6263; `is_opening` rows = 0; combinations with more than one opener = 0. Staging holds no affected opener rows, so there is nothing to repair there. Production was not read. No writes, no Discord posts, no provider calls.

## Merge SHA Binding

Merge SHA: `bcaeede71d124cc06d95e02b39397a35bf22c23a`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1937
