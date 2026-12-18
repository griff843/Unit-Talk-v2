# PROOF: WORK-2026121571

MERGE_SHA: cb9bbb471b5a3e3ca085aa077712038f7ccb2f3e

Issue: WORK-2026121571
Tier: T3
result: pass
Verified source commit: 807749ae2a4897cd5a455b61a9a4a75b97e8ebe6
Full test suite: PASS in PR CI run 49954889484, on head 645dda1bfa4d6f3911726a0cd77e74bccefdad0e, before the branch was levelled with main. It runs again on this head.

## ASSERTIONS:

- [x] 1. The full static run starts with an empty shared folder and leaves it empty.
- [x] 2. The hung-league file passes 20 of 20 runs beside 2,000 saved replies. The old one doesn't.
- [x] 3. With the healthy league held up for 400 ms, the old test fails and the new one passes. Measured by the author.
- [x] 4. Five faults put into the collector on purpose each make the file fail, not hang. Measured by the author.
- [x] 5. The same tests run as before, and none is newly skipped. The two skips are the live database tests, which don't run locally.
- [x] 6. Both live database tests in `sgo-usage-budget.test.ts` run and pass in the PR's two database jobs.
- [x] 7. Only the seven test files change under `apps/`, and `lane:check` passes for hygiene.
- [x] 8. Type-check, eslint and `pnpm verify` pass in PR CI.

## EVIDENCE:

### The seven files, in a clean copy

```text
eslint ok
type-check rc=0
apps/ingestor/src/ingest-league-timeout.test.ts # tests 5 # pass 5 # fail 0 # skipped 0 
apps/ingestor/src/ingestor-cycle-singleton.test.ts # tests 4 # pass 4 # fail 0 # skipped 0 
apps/ingestor/src/ingestor-loop-resilience.test.ts # tests 7 # pass 7 # fail 0 # skipped 0 
apps/ingestor/src/ingestor.test.ts # tests 128 # pass 128 # fail 0 # skipped 0 
apps/ingestor/src/player-prop-ingest.test.ts # tests 7 # pass 7 # fail 0 # skipped 0 
apps/ingestor/src/provider-offer-replay.test.ts # tests 2 # pass 2 # fail 0 # skipped 0 
apps/ingestor/src/sgo-usage-budget.test.ts # tests 106 # pass 104 # fail 0 # skipped 2 
files in the shared folder: 0
```

### Beside 2,000 real saved replies

The folder held 2,000 replies that earlier test runs had left. The old file is the one on main before this change.

```text
saved replies at the start: 2000
new file beside 2,000 saved replies: 0 of 20 runs failed; saved replies now 2000
old file beside 2,000 saved replies: 14 of 20 runs failed
lane:check PASS lane=hygiene files=10
```

A first try with 2,000 made-up filler files showed no failure with either version, because the collector doesn't count files it didn't save. It proves nothing and isn't used.

### Full static check

`pnpm verify:static` ran in a clean copy with this exact patch on top of commit bb1adc12e5ff228d3212672e1ec4867452e9fb82, the safety hooks of WORK-2026121557, which don't touch the collector. Settings were made up, from the CI file.

```text
before: 0 files
verify:static rc=0
133 test summaries with # fail 0, none with a failure
after: 0 files
```

Without the patch, the same run left 299 files.

### Measured by the author (ut-db-remediation), in their own copy

- With the healthy league held up for 400 ms, the old cycle test fails and the new one passes.
- Each of these faults makes the file fail: no cut-off at all; the request isn't cancelled; the cycle waits for the hung league; a cut-off stops the cycle; the limit is applied too early. With the cut-off removed, the file fails in about 92 seconds instead of hanging.

### The live database tests in CI

From CI run 49954889484 on head 645dda1bfa4d6f3911726a0cd77e74bccefdad0e. The branch was levelled with main afterwards, which brought in WORK-2026121557 and changed none of the seven files. CI runs again on the new head.

```text
[ephemeral-proof] fresh pass        apps/ingestor/src/sgo-usage-budget.test.ts (106/106, 3s)
[ephemeral-proof] upgrade pass        apps/ingestor/src/sgo-usage-budget.test.ts (106/106, 4s)
verify: success
```

### Independent review

The reviewer approved the order and this patch, sha256 1c5782f8296cfb54c527b8e341d438451e5ee0dce58723351a12e027e12ed6bb, with nothing required. They ran all seven files, and two breakages of their own were caught.

### Lane start

The first start was refused: the full test run passed, but the order's criteria were numbered and the check wants bullets. Only those eight marks changed. The second start passed all 38 checks. Before each start, the leftover files in the control checkout's shared folder were moved to a backup folder: 11 files, then 299. None was deleted.

### Type check and R-level check

```text
pnpm type-check
rc=0

npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 13
Rules matched: ingestor-provider
```

## Verification

The commands and their output are above. **Not run locally on this commit:** `pnpm verify` and `pnpm test`. PR CI runs `pnpm verify` on the PR head.

## Runtime Verification

None, on 807749ae2a4897cd5a455b61a9a4a75b97e8ebe6. Only tests change. Nothing was deployed, and no staging or production database was read or changed.

## Merge SHA Binding

Merge SHA: `cb9bbb471b5a3e3ca085aa077712038f7ccb2f3e`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1957
