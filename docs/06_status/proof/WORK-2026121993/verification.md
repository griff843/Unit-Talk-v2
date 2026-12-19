# PROOF: WORK-2026121993

MERGE_SHA: d9e6abf7f584683c9011f633e50658ecefe2b436

Issue: WORK-2026121993
Tier: T1
Verified source commit: 5355ab1db513216521f190b8a884519a733b91b2
Local result: static PASS. Writable DB verification deferred to hosted CI. See the PR checks on each head.

## ASSERTIONS:

- [x] PR static work starts independently. The first hosted static job started at 17:58:18 UTC on December 19, one second after the upgrade job. Static finished in 486 seconds, overlapping the 685-second upgrade job.
- [x] Both routes keep their checks. The test “PR static checks start independently, match main and feed the required gate” compares the ordered step lists and the push conditions.
- [x] “mutations cannot detach, skip, privilege or silently change static checks” rejects removing needs, always(), output mappings, comparisons or push steps, conditional push steps, command drift, secrets, environments and write access.
- [x] “static gate rejects stale or missing evidence and unexpected job results” runs the actual Bash gate with mutated events, outcomes and identifiers. Existing DB producer and lane-record tests remain in place.

## EVIDENCE:

| Draft trial | Expected rejection | Hosted run |
| --- | --- | --- |
| Failed fresh DB harness | DB producer assertion | [attempt 1](https://github.com/griff843/Unit-Talk-v2/actions/runs/50520460929/attempts/1) |
| Retry only failed jobs | Old static attempt rejected after the fresh leg passed | [attempt 2](https://github.com/griff843/Unit-Talk-v2/actions/runs/50520460929/attempts/2) |
| Timeout on pr-static only | Cancelled static job rejected after all four DB legs passed | [cancelled job](https://github.com/griff843/Unit-Talk-v2/actions/runs/50522588073) |
| Failing static test | Static failure rejected | [failed test](https://github.com/griff843/Unit-Talk-v2/actions/runs/50523774650) |

The negative controls are absent from the review diff. Rerun the whole workflow for ordinary retries.

Baseline on 20 successful first attempts as of December 19 was 785 seconds median and 1030 seconds p90. The median DB span was 226 seconds. The median verify job was 456.5 seconds including 406.5 seconds of static work. Summed job time was 18.7 minutes at baseline. The draft failure runs establish concurrency only. Compare 20 successful first attempts after merge, including runner minutes and retry frequency. Target median at most 665 seconds with no p90 or flake regression.

## Verification

Local verification repeated on 5b32f7421bae47be00e3bf391771ce9a3dbc5fd1 with the same result. The first [hosted attempt](https://github.com/griff843/Unit-Talk-v2/actions/runs/50525078536/attempts/1) passed static checks but failed to bind port 54322 during disposable upgrade setup. Record that as a runner failure separately from the intentional trials.

```
pnpm exec tsx --test scripts/ci/staging-path-enforcement.test.ts scripts/ci/ephemeral-db/ephemeral-proof.test.ts
# tests 104
# pass 104
# fail 0
# skipped 0

pnpm exec eslint scripts/ci/staging-path-enforcement.test.ts scripts/ci/ephemeral-db/ephemeral-proof.test.ts
exit=0
git diff --check
exit=0
pnpm verify
> verify:commands
> test:live-db
> test:db
> ci:assert-staging
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=127.0.0.1).
pnpm test:db
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=127.0.0.1).
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
```

Node 22.24.0 in Ubuntu. The static phase passed before the staging guard stopped the local run. The lane manifest defers writable proof to hosted CI. The PR tracks final run and review status. After merge check the staging producer, inline static steps, receipt and lane close.

## Merge SHA Binding

Merge SHA: `d9e6abf7f584683c9011f633e50658ecefe2b436`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1987
