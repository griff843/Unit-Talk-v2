# PROOF: WORK-2026122720

MERGE_SHA: pending merge
ASSERTIONS: 5
EVIDENCE: docs/06_status/proof/WORK-2026122720/verification.md, docs/06_status/proof/WORK-2026122720/diff-summary.md, docs/06_status/proof/WORK-2026122720/evidence.json

Issue: WORK-2026122720
Tier: T1
result: pass for the local checks named below
Verified source commit: 41deb9fc275209d498ac68260023e8af648e56ce
Database: NOT TOUCHED by this change or by these checks.
Scheduled run of the report: NOT RUN. It can start only once the workflow is on main.

## Summary

This adds the new merge approval rules and a daily report that compares them with the live Merge Gate. It switches nothing: the live gate does not read the new files.

## ASSERTIONS:

- [x] **AC1** No live check, wrapper or workflow reads the new modules, and `merge-gate.yml` and `merge-gate-verdict.cjs` are unchanged. Checked with git, see EVIDENCE.
- [x] **AC2** The report's workflow has read-only permissions and no production credential, and the script makes only GET requests and prints to stdout. Read from the two files; its first run by GitHub is still to come.
- [x] **AC3** The report names every PR the live gate refuses and the new rules would allow. Tests: "the shadow report flags a PR that only the new rules would let through" and "the shadow report counts an owner verdict for T1 only, and never past a refusal". One run by hand found none.
- [x] **AC4** The reserved list is checked against the real workflows. Test: "every script a workflow runs with production credentials and no environment approval is owner-reserved". The one exception is under Limits in the work order.
- [x] **AC5** `pnpm type-check`, `pnpm lint` and `pnpm test` pass.
- [ ] Not shown: the report as a scheduled workflow, and any gate or wrapper that uses the new rules.

## EVIDENCE:

### Local checks on 41deb9fc2

```text
pnpm type-check                               exit 0
pnpm lint                                     exit 0
pnpm test                                     exit 0
  all groups          # tests 9828  # pass 9808  # fail 0
scripts/ops/merge-gate-verdict.test.ts        # tests 67  # pass 67  # fail 0
```

### Nothing live reads the new files

```text
git diff --quiet origin/main HEAD -- .github/workflows/merge-gate.yml scripts/ops/merge-gate-verdict.cjs   exit 0
git grep -lE "merge-approval|owner-reserved-paths|approval-shadow" HEAD
  outside the lane records: only approval-shadow.yml, the six new scripts, merge-gate-verdict.test.ts and the work order
```

### Deliberate breaks

Each was made alone in a scratch copy with the same code (5279228fc) on 2026-12-27, then undone.

```text
accept a review of another head                          # pass 66  # fail 1
take apply-all-migrations.ts off the reserved list       # pass 66  # fail 1
ignore a later refusal by the owner                      # pass 66  # fail 1
```

### The report, run by hand

`node scripts/ops/approval-shadow.mjs 60 --json`, read-only, on 41deb9fc2, 2026-12-28T12:51Z: all open PRs and the last 60 merged.

```text
PRs read                                                  99
skipped, no tier label or work id                         25
judged                                                    74
refused by the live gate, allowed by the new rules         0
allowed by the live gate, refused by the new rules        35
```

The 35 were merged or opened under today's rules, which never asked for a separate review. Most lack one, or touch a path that would need the owner. That is the intended difference, and whether it is acceptable is the owner's decision at the switch.

## Verification

Command: pnpm verify. It was not run end to end on the workstation; its type-check, lint and test steps were, as listed above. This PR's CI decides `pnpm verify` and `pnpm test:db` on the head that carries this proof.

## Runtime Verification

There is no runtime behavior to prove: the change adds no application code and no database access. The only new thing that runs is the report, shown above by hand.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2066
