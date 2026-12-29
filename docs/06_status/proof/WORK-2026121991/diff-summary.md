# WORK-2026121991 settlement controls

A manual review is a request for an outcome. It does not establish a result. A validated Track Only pick can already have a result. The operator needs different actions in these two cases.

| Command Center file | Change |
|---|---|
| src/lib/settlement-state.ts | Resolve the correction chain and compare it with the identity read. Return no decision for inconsistent evidence. Share the existing score and audience inputs. |
| src/app/settlement/page.tsx | Load the existing identity read at the decision point and pass the selected pick into the workbench. |
| src/app/picks/[id]/page.tsx | Apply the same decision and context on pick detail. |
| src/components/SettlementWorkbench.tsx | Show the selected pick before lookup. Label open review as unsettled and keep correction separate. |
| src/components/SettlementForm.tsx | Show the advisory result and recheck evidence and overrides when confirming. Wrap long source URLs. |
| src/lib/settlement-state.test.ts | Exercise review, corrections, contradictory history, Track Only and ambiguous selections. |
| e2e/recovery/settlement-truth.spec.ts | Check both routes and both widths with a synthetic posted spread. Cancel before submission. |

The work packet, sync record, lane manifest, model routing and proof belong to this lane. No queue redesign, additional reader, schema, writer, provider, delivery or deployment change.

The governed update incorporated #1983 and its lane closure at 9d6826c8c. The seven Command Center files retain the hashes reviewed at 4f814eda1. This follow-up changes proof only.

## SHA Binding

Execution SHA: fb4ad63bf7c118feaa2131bef953cf6269eada01
Merge SHA: 041b38a91c91e1b4fe94cd57d40027e0a2026aca
PR: https://github.com/griff843/Unit-Talk-v2/pull/1985
