# Diff summary: WORK-2026112101

MERGE_SHA: 3d27bb39c9675781b16c8d6a200f48f6ace8f16f

## Evidence

| File | Change |
|---|---|
| packages/domain/src/discord-presentation.ts | New `pickTitleLine` helper used by `buildPickPresentation`. The line is appended only when the selection does not already state its number (compared numerically), never with `@`. Spread, handicap, run-line and puck-line markets keep their sign; totals and props show the bare number. |
| packages/domain/src/discord-presentation.test.ts | Three title tests: line already stated, line appended without `@`, no line. |
| .ops/work/WORK-2026112101.md | Repo-owned work order. |
| docs/06_status/proof/WORK-2026112101/** | This proof bundle. |

No change to delivery targets, kill switches, outbox, entitlement, Track Only gating, schema or artwork behaviour.

## SHA Binding

Verified source SHA: da81edfe56382e6f4c457467d9cb8d213bc0e9a5
