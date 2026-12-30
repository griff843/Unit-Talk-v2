# Diff summary: WORK-2026122561

| File under apps/command-center/src | Change |
|---|---|
| app/picks/[id]/page.tsx | Show saved offer next to pick identity. |
| components/SavedOffer.tsx | Compare reported and saved prices with explicit uncertainty and Eastern time. |
| lib/saved-offer.ts | Interpret existing Smart Form metadata, field edits and historical quote age. |
| lib/saved-offer.test.tsx | Six synthetic checks covering the model, panel and server page. |

The remaining changes are this work order, lane manifest, sync record and local proof. No new reads, actions, environment variables or database changes.

Current source da16df4b4c5f65f189c51576b59d8ef5965d3a0b includes main 79a1e97535330486f444a554d009434a5f0d2479. The four Command Center files are byte-identical to 4fc322fc91a5fdb122dd54c69920e48a6c27e89e. No Command Center code changed during the sync.

Codex wrote the code. Claude took over the lane at 4fc322fc9 on 2026-12-28 and refreshed the proof. The lane record is parked while the PR waits for merge approval.

## SHA Binding

Merge SHA: pending merge
PR: #2045
