# Diff summary: WORK-2026122201

Source commit: 3cdd67db9a6ac9d936b567d22b620161a52da849

- The retired workflow and shell harness are absent. Restoring the YAML alone makes the WORK-2026122201 test fail.
- The lane closer differs only in one comment. The dispatch command and merge-closeout mutex remain in place.
- Only the obsolete reminder was removed from Claude settings. Required checks, secrets and other consumers are unchanged.
- The first post-merge push must still demonstrate automatic repository closure and no Linear Auto-Close run.

## Verification

See verification.md and evidence.json for the measured results.

```
.claude/hooks/commit-msg-linear-check.sh           |   57 -
 .claude/settings.json                              |    9 -
 .github/workflows/linear-auto-close.test.sh        | 1246 --------------------
 .github/workflows/linear-auto-close.yml            |  302 -----
 .github/workflows/post-merge-lane-close.yml        |    2 +-
 .ops/sync/WORK-2026122201.yml                      |  306 +++++
 .ops/work/WORK-2026122201.md                       |   51 +
 docs/05_operations/DELEGATION_POLICY.md            |    4 +-
 docs/05_operations/REQUIRED_CI_CHECKS.md           |    6 +-
 docs/05_operations/REQUIRED_SECRETS.md             |   24 +-
 docs/06_status/lanes/WORK-2026122201.json          |   78 ++
 .../proof/WORK-2026122201/diff-summary.md          |   35 +
 docs/06_status/proof/WORK-2026122201/evidence.json |   50 +
 .../proof/WORK-2026122201/model-routing.json       |   27 +
 .../proof/WORK-2026122201/verification.md          |   52 +
 scripts/ops/workflow-hardening.test.ts             |   40 +-
 16 files changed, 631 insertions(+), 1658 deletions(-)
```

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1998
