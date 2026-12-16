# PROOF: WORK-2026121518

MERGE_SHA: 0251d397071d6f5b327c355525ddca16c962609a

Issue: WORK-2026121518
Tier: T1
result: pass
Verified source commit: bda33ad1ff41bce113f80afecadff8812b0d9586
Hosted staging: NOT RUN (runs on `main` after the merge)
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)

## ASSERTIONS:

- [x] **On a real database:** the ingestor reads the database size through the API, with one call to `ingest_database_bytes`, and gets the database's own answer (AC11).
- [x] **On a real database:** grading saves one-sided evidence as `FALLBACK_SINGLE_SIDED` and two-sided evidence as `PAIRED`, and the database refuses the old label (1528-AC6, 1528-AC11a).
- [x] **On a real database:** a game with only opening prices has no closing price, and ties follow the written rule (1528-AC3).
- [x] **Two-sided CLV is identical before and after,** over 129,792 cases (1528-AC5).
- [x] Every file equals the independently reviewed version.
- [x] Every deliberate breakage that was run is caught by a named test. See below for who ran which, and on what.
- [ ] **Not proven here:** the full suite on this commit (PR CI), hosted staging, real SGO replies, and that the ops webhook reaches a person (1524-AC3, after a deploy).

## EVIDENCE:

### Real database: a temporary one on the GitHub runner

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49825711696, "Ephemeral DB proof", on bda33ad1ff41bce113f80afecadff8812b0d9586. It was started by hand on this lane's branch. The database was at 127.0.0.1 on the runner. No staging, no production, no SGO call.

```text
Fresh install + live suites (job 153519972807): 37 suites, 305 tests, all pass, none skipped
[ephemeral-proof] fresh pass        apps/ingestor/src/sgo-usage-budget.test.ts (106/106, 4s)
[ephemeral-proof] fresh pass        apps/api/src/t1-proof-work-2026121518-closing-price-live.test.ts (2/2, 2s)
Upgrade from production schema + live suites (job 153519972923): 37 suites, 305 tests, all pass, none skipped
[ephemeral-proof] upgrade pass        apps/ingestor/src/sgo-usage-budget.test.ts (106/106, 3s)
[ephemeral-proof] upgrade pass        apps/api/src/t1-proof-work-2026121518-closing-price-live.test.ts (2/2, 1s)
```

The suite lines are from the job logs. The totals are the sum of every suite line in the same log.

### Two-sided CLV before and after (1528-AC5)

`closing-price-old-new.ts` grades the same 129,792 two-sided prices with both versions and prints the count and a hash of every result. `old` is main e3037a00844c0859895a0e24b99826aad73452f2. `new` is the same commit with the six patches. The evidence label is left out of the comparison, because it is the one intended change.

```text
old:
129792 4f58daf0cf12aee354b06dd3a8d18f2949b945ed6793d1bae5e40b48c85440c2
new:
129792 4f58daf0cf12aee354b06dd3a8d18f2949b945ed6793d1bae5e40b48c85440c2
```

### Independent review

| Patch | sha256 | Reviewer |
|---|---|---|
| Part 1: refusals and storage limits | `6214854857c11d6d180c6ffc2d0615d45a27ce346e28111e71c61d5408d64365` | aos-workforce, approved |
| Part 2: limit on saved replies | `cda781aadd3152e9fc0e1f86a98ab6a53a4edf004e822623fed0d4fa5dec23c7` | aos-workforce, approved |
| Part 4: closing prices | `7fd195011ccd616089a8916655515df2e53d3d1b282f78d17ff761862f4cba9b` | aos-workforce, approved |
| Part 4: one row of one book | `fba6d6490f1af2064a0d4d8ff4c0260c3ad810916a2ce334c47262597656ef08` | aos-workforce, approved |
| Part 3: alert when odds stop | `d43be35a533e0717fff94836fe1655bcb0d32f4d6c3ba0ae37655900ed067d7d` | ut-capper-acceptance, approved |
| Live tests, no product code | `10593a3fa5b36e041d9a94e224d229becf3e63abcef5990c970ca0a1d2fe6022` | aos-workforce, approved |

The six patches, in this order, were reviewed as one tree, 3baac5f1f27da4c36130c5cb29e8b63e6acf818d. Every one of the 39 files they change is identical in that tree and in the verified source commit.

### Rules broken on purpose

Each break removes or bypasses one rule, then runs the tests for that file. "Caught" means a named test failed.

| Part | Breaks | Caught | By, and on what |
|---|---|---|---|
| Part 1 | 81 | 81 | The author, on this exact patch before the other five were added |
| Part 3 | 9 | 9 | The reviewer, on this exact patch over Part 1 |
| Part 4 | 38 | 38 | The author, before the patches were combined. The last 6 cover the one-row rule |
| Live tests | 9 | 9 | On GitHub, on both the fresh and the upgraded database, runs 49794239518, 49794245722, 49794251156 and 49794256248. The reviewer read the logs |

These were not repeated on the verified source commit. Its files are the same as the reviewed ones.

### Checks that ran where

| Where | What |
|---|---|
| GitHub runner, temporary database | The live suites, above |
| PR CI | `pnpm verify`, which includes lint, `pnpm type-check`, build and `pnpm test`, and the live suites again. Not finished when this was written |
| Local, no credentials | Type-check, ESLint and focused tests. See below |
| Hosted staging | Nothing yet. Runs on `main` after the merge. `ingest_database_bytes()` was applied there on 2026-12-16 |
| Production | Nothing, by design |

## Verification

Run on the reviewed tree 3baac5f1f27da4c36130c5cb29e8b63e6acf818d, in a copy without credentials, on 2026-12-16 from 12:16:42Z to 12:19:44Z, by the recap session:

```text
PASS type-check
PASS eslint, 34 changed files
PASS all files together:  tests 1036, pass 1032, fail 0, skipped 4
```

The four skipped tests need a real database. They are the ones that ran on the GitHub runner, above.

**Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` and the temporary-database suites on the PR head.

## Runtime Verification

Run on bda33ad1ff41bce113f80afecadff8812b0d9586: the temporary-database run above. No running service was measured. Nothing was deployed.

## Known limits

- **Refused player props on a short slate might not stop ingestion.** The PM accepted this, because the new monitor alerts when a league has no good cycle for 30 minutes.
- **The storage stop** only stops new odds. One cycle can pass a limit first, and the reading leaves out write-ahead logs.
- **If the host or the grading container dies,** nobody is told on time.
- **If SGO answers normally but sends no events on a game day,** there is no alert.
- **Picks already graded are not changed.** Closing marks and market values saved before this change are not corrected.
- **Production does not have `ingest_database_bytes()` yet.** Until it is applied there, ingestion would skip its first cycle and then stop, because it can't read the size. That needs Griff's approval. Applying it later doesn't clear a stop already recorded: a person must also set `UNIT_TALK_SGO_STOP_CLEAR_ID`.
- **The closing price is the last saved price at or before the start, however old.** If collection had stopped, a day-old price would count.
- **The limit on saved replies (Part 2) was not broken on purpose.** The 137 breakages cover the other parts.
- **No test fails if the line that starts the alert monitor is removed.** The line is there at this head.

## Merge SHA Binding

Merge SHA: `0251d397071d6f5b327c355525ddca16c962609a`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1948
