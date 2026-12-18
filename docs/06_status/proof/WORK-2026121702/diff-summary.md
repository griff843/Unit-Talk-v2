# Diff summary for WORK-2026121702

| File | Change |
| --- | --- |
| `apps/command-center/src/app/page.tsx` | Queue-first Operations Home with independent health and containment signals, operator counts and recent pick activity. Each exception points to the existing operator screen. |
| `apps/command-center/src/lib/data/operations-home.ts` | Reads the latest persisted worker heartbeat through the existing privileged data boundary. |
| `apps/command-center/src/lib/operations-home-model.ts` | Orders exceptions and distinguishes overdue, unknown and intentionally blocked states. |
| `apps/command-center/src/lib/operations-home-model.test.ts` | Covers heartbeat freshness, unknown inputs, containment and queue priority. |
| `apps/command-center/e2e/recovery/overview-truth.spec.ts` | Verifies the updated Home with scoped counts, unavailable runtime health and a 390-pixel viewport. |
| `.ops/work/WORK-2026121702.md` | Records the user-authorized scope and acceptance criteria. |

Discord remains contained. The Performance chart is outside the work order.

## SHA Binding

Merge SHA: 45b17c163c6a61dd550382121bf877da86320f7b
