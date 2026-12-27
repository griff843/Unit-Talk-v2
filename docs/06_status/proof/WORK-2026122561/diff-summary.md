# Diff summary: WORK-2026122561

| File under apps/command-center/src | Change |
|---|---|
| app/picks/[id]/page.tsx | Show saved offer next to pick identity. |
| components/SavedOffer.tsx | Compare reported and saved prices with explicit uncertainty and Eastern time. |
| lib/saved-offer.ts | Interpret existing Smart Form metadata, field edits and historical quote age. |
| lib/saved-offer.test.tsx | Six synthetic checks covering the model, panel and server page. |

The remaining changes are this work order, lane manifest, sync record and local proof. No new reads, actions, environment variables or database changes.

Refreshed source feb762a9454c4421470ebaa35ee18a7c0726e8fc includes main 5e2876da303c23c58158d9e807e88665feccaaec. No Command Center code changed during the refresh.

## SHA Binding

Merge SHA: pending merge
PR: #2045
