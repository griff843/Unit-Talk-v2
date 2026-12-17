# Diff summary: WORK-2026121557

MERGE_SHA: pending merge

PR: https://github.com/griff843/Unit-Talk-v2/pull/1956
Verified source commit: 850b635c974b2d1442d36daf4484720c17f7a9fd
The seven files were last changed in: 4dda00deaff828c515b19979124f0a1ad525bc54

The safety hooks run from any folder, and refuse when they can't. Seven files, 372 insertions(+), 31 deletions(-).

| File | Change |
|---|---|
| `.claude/settings.json` | Every hook starts by absolute path. The four guards refuse when they can't run, and have a time limit |
| `.claude/hooks/bash-safety-guard.sh` | Catches more spellings of a hard reset and a forced recursive delete |
| `.claude/hooks/tier-c-path-guard.sh` | The hooks and their settings join the protected list |
| `.claude/hooks/session-start.sh`, `.claude/hooks/post-compact-reinjector.sh` | Read the project folder, not the current one |
| `scripts/ops/workflow-hardening.test.ts`, `scripts/ops/proof-check.test.ts` | Nine new tests, and one updated for the new command |

`.claude/hooks/pre-proof-validator.sh` was approved for change but didn't need one. No product code, permission or CI change.
