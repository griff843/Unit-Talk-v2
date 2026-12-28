# PROOF: WORK-2026122713

MERGE_SHA: 063bb6f78be58efb5f75333e39c6d4415be7dcb3

Issue: WORK-2026122713
Tier: T2
Verified source commit: 810564b063a156101200957bf8651becf6f9e22e
result: pass
Scope: how a live results reply is saved in `raw_payloads`. This change does not turn results on.

## ASSERTIONS:

- [x] A live results reply is saved in `raw_payloads` only as the summary (test "a live results reply is saved as a summary and still stores its scores").
- [x] The scores in that reply are still stored (same test).
- [x] A backfill reply is still saved whole (same test).
- [x] Price replies do not change. Read from the diff: only the results archive call changed.
- [x] The full reply still goes to the host's files. Read from the code by the separate reviewer; the new test does not check it.
- [ ] A real results reply in production is saved as a summary. Not shown yet: it needs a deploy that carries this change, with results on.

## EVIDENCE:

```
pnpm type-check                        exit 0
pnpm lint                              exit 0
pnpm test                              exit 0: 9797 tests, 9777 pass, 0 fail, 19 skipped, 1 todo
apps/ingestor/src/ingestor.test.ts     131 tests, 131 pass, 0 fail
```

Deliberate breaks, each made alone and undone, run on ingestor.test.ts:

```
the zero limit is removed              pass 130  fail 1
a backfill gets the zero limit too     pass 130  fail 1
```

A separate reviewer read the change, the archive code and every reader of `raw_payloads`: no blocking finding. Nothing reads the saved replies back. One remark: the summary's reason says `payload_too_large` even though the reply is small; no code reads that field.

## Verification

- `pnpm type-check`, `pnpm lint`, `pnpm test`, the ingestor test and the deliberate breaks were run on the lane's workstation with the files of the verified commit. The replies in the tests are made up.
- `scripts/ci/r-level-check.ts` against main gives Verdict: PASS. Rule matched: ingestor-provider.
- `pnpm verify` was not run end to end on the workstation. CI runs its steps on the pull request's head.

Not run: `pnpm test:db` against staging, any SGO request, and any deployment.

## Merge SHA Binding

Merge SHA: `063bb6f78be58efb5f75333e39c6d4415be7dcb3`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2065
