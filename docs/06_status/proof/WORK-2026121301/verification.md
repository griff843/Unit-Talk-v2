# PROOF: WORK-2026121301

MERGE_SHA: pending merge

Issue: WORK-2026121301
Tier: T1
result: not_run

Implementation commit: 28846175d9d78120a79b9abc83c2ee9563d6ea5c

## ASSERTIONS:

- [x] lane-start.test.ts covers the writer and schema, including invalid prior history.
- [x] lane-link-pr.test.ts checks all eight fixed identity fields and proves every permitted path or time change using the preserved parent.
- [x] A reset to the original values cannot erase an intervening unexplained change.
- [x] The historical reader preserves the original CI database obligation. It creates no token.
- [x] Full static verification on Linux at the implementation SHA.
- [ ] Live database verification and final-head CI.
- [ ] PM-authorized post-merge close of #1776. This is a separate action after merge.

## EVIDENCE:

The admitted checkout ran `node_modules/.bin/tsx --test scripts/ops/{lane-link-pr,lane-start,historical-closeout,lane-close}.test.ts`.

```text
1..351
# tests 351
# suites 0
# pass 351
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 352079.513962
```

The original reader refused the historical checkout and #1899. The candidate read #1776 through recoverHistoricalMergedPreflight using the GitHub merge identity in memory and #1899 through readImmutablePreflightEvidence. Removing all legacy pins caused #1899 to fail as expected. No live close or metadata edit occurred.

```text
Original refused. Historical reader: {
  source_commit: '0d805919fa3916a6a98e49796786cc8a770d0a46',
  head_sha: '44cf6556772b179cd361548659ce1291f10ccbb6',
  merge_sha: '7b287649dc97cf1c480740b091071358a8fe8864',
  token_recreated: false
} deferred_to_ci
WORK-2026120601 e9d4cdd9123ffa134b39abddb8103ac4fe46f57d
original refused, candidate { sourceCommit: 'a84546e75dba89e321ace0dbd082b732503eb8f8' }
```

### Origin inventory

Enumerated published heads and required each tip to resolve to a commit locally. Filtered the log to exact readmission subjects. The list records candidates only. A pinned SHA still needs a valid parent and post-image at runtime.

```bash
set -eo pipefail
git ls-remote --heads origin | cut -f1 | sort -u | git log --stdin --format='%H %s' --grep='existing branch readmission metadata' | grep -E '^[0-9a-f]{40} chore\(lanes\): [A-Z0-9]+-[0-9]+ existing branch readmission metadata$'
```

```text
1636 published heads
baa8b224751a474328bdef192ba4c749b46e2e0c WORK-2026120601
ea19378c21b61e3500b5eda0248cc8542334ee37 WORK-2026120601
8abdcef59426de1370e6f473e90e775a9ff8c39d WORK-2026102205
6439ba8941d3d909fe84f4d1036044a5152bc5d0 UTV2-1980
1a8d841fc0e7fa13ef59eeec8f56317bb76b9061 WORK-2026102501
aadec694df03e85e60d5341a4c5f9a7e5feabcd3 WORK-2026102506
c390204d687eb30f99ca5f0d0d905b7b4067b586 WORK-20260929
28c0ed7196a34e8e436af9a83e09216bf9259e56 WORK-2026092302
05342081ee838b696ff2947232b648b9ac21e0a1 UTV2-1892
522ef1cc14e94ff282ab1297679483eaf789ac7e UTV2-1950
04c45f5cfb520660b7283b53b9f1b243db020a8f UTV2-1684
```

### Negative controls

In a disposable fixture, each run changed a single reader condition and ran the targeted real-Git regression with `tsx --test --test-name-pattern`. Each named test failed after its corresponding mutation. The reader source matches the admitted commit.

```text
recorded caught
legacy caught
unlisted caught
parent caught
subject caught
prefix caught
gap caught
first time caught
last path caught
head caught
time caught
ordinary caught
reset caught
```

## Verification

- `pnpm type-check` passed.
- ESLint on the five changed TypeScript files passed.
- `git diff --check` passed before commit.
- `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` on the implementation commit

```text
Verdict: PASS
Changed files: 9
Rules matched: (none) — no R-level artifacts required for this diff
```

The initial static command stopped at a missing local.env. The repository's non-database CI fixture passed the environment validator. No live database credentials were linked.

### Static run at 28846175d9d78120a79b9abc83c2ee9563d6ea5c

The mounted checkout passed the build and repository lint. During the app tests, startup probes exceeded the unchanged 10-second subprocess timeout. A retry moved the failures to different probes. On a clean Linux snapshot of the identical commit, all six original startup tests passed in 2.146 s. No source edits or timeout changes were used.

The snapshot was checked against the commit before and after the run. It used frozen offline dependencies and the credential-free local.env from the verify job. The full run completed with exit code 0.

```text
pnpm verify:static
TAP totals across suites
pass 8923
fail 0
skipped 17
todo 1
14 command definitions verified
139 migration files verified with no duplicate versions
138 forward migration files checked with no findings
```

Live DB testing remains deferred to an authorized isolated target. No staging or production write was attempted. This is evidence of the static pass only. The final PR head requires independent CI.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
