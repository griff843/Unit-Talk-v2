# Diff summary: WORK-2026121301

MERGE_SHA: pending merge

| File | Change |
|---|---|
| scripts/ops/shared.ts | Type and validate optional readmission history. |
| scripts/ops/lane-start.ts | Read the preserved branch blob and append its path, time, parent and PR to the new history. |
| scripts/ops/lane-link-pr.ts | Check intervening changes, immutable fields and continuous entries. Require pinned commits for legacy readmissions. |
| scripts/ops/lane-start.test.ts | Exercise fresh and repeated admissions and malformed history. |
| scripts/ops/lane-link-pr.test.ts | Exercise recorded transitions, pinned commits, forged changes, resets, dated post-cutoff forgeries, all eight fixed fields through both paths and the original database obligation in real Git repositories. |

The native lane manifest, sync record and proof files are control metadata. Their Windows executable bits were cleared in Git. No CI workflow, database, authority mode or live lane history is changed by this patch.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1934
