# Diff summary: WORK-2026121705

Code commit `7c0871453a1ccf51b9e050649dc10500200821ea`. It holds two reviewed patches, applied unchanged:
- `WORK-2026121705-api-part-v2.patch` (sha256 `4e6b368476bfef0393ffbc52ccf23d2eea1639de129b0d74a1d13fd1e9a36c84`);
- `WORK-2026121705-worker.patch` (sha256 `1c4759a9c2bfda962bcb86f497f32c35a22858a02008b7dd6d75122360a408e1`), applied under Griff's approval of that patch and those two files, typed in the executor's session.

Figures from `git diff --stat 825a7fd70 7c0871453 -- . ':!docs/06_status' ':!.ops'`: 5 files, 261 insertions, 24 deletions. Scope of this figure: code and tests only, without the lane records and this proof.

| File | Change |
|---|---|
| `apps/worker/src/pick-card.ts` | The pick card edit adds `embeds: []` to its `payload_json`. The edit that adds the image also removes the text embed, so the message ends as the image and its alt text. The post, and the order post first then edit, are unchanged (a comment and one field). |
| `apps/worker/src/pick-card-cases.ts` | The edit test is renamed "pick cards: one edit of that message replaces the text with one image and its alt text". It checks that the payload's keys are exactly `allowed_mentions`, `attachments` and `embeds`, with `embeds` empty, and no content, flags or components. |
| `apps/api/src/recap-card-step.ts` | The recap edit no longer keeps the text embed. One image is a plain attachment (`embeds: []`). Several images each get an embed holding only that image, with no title, fields, text or color, so Discord shows each card whole instead of a cropped grid. After a successful edit, a new `removeLaterPages` deletes pages 2 and later of the same recap. Before deleting, it reads the switch and the stop again, and it stops on the first of these: a failed or slow check, switch off, stop on, no bot token. Each delete is sent once. A failed or refused delete is not retried and the next one goes ahead. A delete past the new 20-second `deleteMs` limit is aborted, and none after it is sent. The `recap-cards.added` log line gains `laterPages`, `deletedPages` and `deleteSkipped` only when there were later pages. |
| `apps/api/src/recap-service.ts` | `postRecapSummary` passes `laterPages: sent.slice(1)` to the card step. The test hook type adds `deleteMs`. |
| `apps/api/src/recap-card-cases.ts` | The fake Discord records DELETE requests and can refuse or delay them. Existing tests are updated for the new edit body. Six tests are new: cards on against cards off, a failed edit, a stop after the edit, a refused delete, the delete time limit, and one message. |

No migration, data change, deploy, post or switch release. Outbox rows and receipts are not written by the new code. A missing `recap-cards` switch row still means text only.

## SHA Binding

Merge SHA: 9ad3e6fa154ca8c22849358698f7f48f23304d22
Verified source commit: 7c0871453a1ccf51b9e050649dc10500200821ea
