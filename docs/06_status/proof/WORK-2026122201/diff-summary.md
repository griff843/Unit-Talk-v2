# Diff summary: WORK-2026122201

Source commit: e1823f2b4717ab6c89a0abfe8fb2a3ec839e0b9e

- The retired workflow and shell harness are absent. Restoring the YAML alone makes the WORK-2026122201 test fail.
- The lane closer differs only in one comment. The dispatch command and merge-closeout mutex remain in place.
- Claude settings removed the commit reminder. The inventory now explains when P0 Protocol requires the token. Required checks, secrets and other consumers are unchanged.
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
 .../proof/WORK-2026122201/diff-summary.md          |   37 +
 docs/06_status/proof/WORK-2026122201/evidence.json |   58 +
 .../proof/WORK-2026122201/model-routing.json       |   27 +
 .../proof/WORK-2026122201/verification.md          |   54 +
 scripts/ops/workflow-hardening.test.ts             |   40 +-
 16 files changed, 643 insertions(+), 1658 deletions(-)
```

## Merge SHA Binding

Merge SHA: `03d351bce00398db1897cb490825c519785c4b17`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1998
