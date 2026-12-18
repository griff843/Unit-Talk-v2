# Diff summary: WORK-2026120303

MERGE_SHA: 8c483f73274f55358228b2535490b884dd95bbdb

PR: https://github.com/griff843/Unit-Talk-v2/pull/1871
Verified source commit: 72c141c584569b0338a261c80626a37401451dff
Base: origin/main 89a5fb933764ff70f1475bdd7fa4b8f5aa05b0f9

`Required Check Refresh` ends green on three known non-signal completions instead of throwing, and every other refusal is unchanged. Three files, 135 insertions(+), 2 deletions(-), outside lane records.

| File | Change |
|---|---|
| `.github/workflows/required-check-refresh.yml` | A `nonSignals` map (CI push, Merge Gate pull_request) and a non-success conclusion on a trusted run end with a log line and no read or mutation. Placed after the repository, completion and payload/API identity checks. Blob e4f5055a97ef7dbda5cdb7099c359ba76f2f063e |
| `scripts/ops/workflow-hardening.test.ts` | One new test for the no-op classes; two lookalike refusal cases that assert "Untrusted workflow_run identity" |
| `.ops/work/WORK-2026120303.md` | The work order |

Lane records (`docs/06_status/lanes/WORK-2026120303.json`, `.ops/sync/WORK-2026120303.yml`) and this proof directory are generated or authored for the lane. No product code, permission, branch protection or secret change.

## Not covered

- `pnpm test:db` and `pnpm test:live-db` on the laptop (WORK-2026121256)
- `Writable DB proof (staging only)`, skipped in PR CI
- The broker on real `workflow_run` events (post-merge only)
- Full `pnpm test`, lint and type-check on the final code, locally (PR CI `verify` runs them)

## SHA Binding

Merge SHA: 8c483f73274f55358228b2535490b884dd95bbdb
PR: https://github.com/griff843/Unit-Talk-v2/pull/1871
