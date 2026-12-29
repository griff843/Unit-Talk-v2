# Diff summary: WORK-2026122101

- deploy/cc-collector.py reduces classified snapshots into in-memory evidence with explicit refusal on uncertainty.
- scripts/ci/cc-collector-test.py exercises the reader and engine with isolated synthetic sources. scripts/ci/cc-collector.test.ts checks child status and named case counts.
- package.json adds exactly one path to the existing test:ops command group.
- docs/05_operations/CC_COLLECTOR_RUNBOOK.md documents reproduction, sources, timing and live blockers.
- Approved work order, generated lane and sync records, and proof artifacts record scope and results.

## SHA Binding

Source: 6d52a00e536f93a15f025545f7c1085b490b6802
Merge SHA: f9db6fc0d303b6d77d0d59c2e353a6ccecfbe4d6
PR: #1993
