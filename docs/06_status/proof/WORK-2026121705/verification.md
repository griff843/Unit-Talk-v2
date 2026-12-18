# PROOF: WORK-2026121705

MERGE_SHA: 9ad3e6fa154ca8c22849358698f7f48f23304d22
ASSERTIONS: 10
EVIDENCE: docs/06_status/proof/WORK-2026121705/verification.md, docs/06_status/proof/WORK-2026121705/diff-summary.md, docs/06_status/proof/WORK-2026121705/evidence.json

Issue: WORK-2026121705
Tier: T1
result: pass
Verified source commit: 7c0871453a1ccf51b9e050649dc10500200821ea
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED. No switch row was created or changed, no service was deployed or restarted, and no Discord message was posted, edited or deleted.

## Summary

Griff's request: no double posts, and the art is the canonical message. When a card is drawn and its edit succeeds, the message becomes the art alone. When drawing or the edit fails, the text stays as it is now. The order, post first and edit after, is unchanged, and receipts and outbox rows are not written by the new code.

- **Pick cards:** the one edit sends `embeds: []`, so the text embed goes in the same edit that adds the image.
- **Recap cards:** one image is a plain attachment. Several images each sit in an image-only embed, so Discord shows each whole. After the page-1 edit succeeds, pages 2 and later of that recap are deleted (Griff's option A, "summary only is fine").

The code is two reviewed patches applied unchanged. The worker patch (sha256 `1c4759a9c2bfda962bcb86f497f32c35a22858a02008b7dd6d75122360a408e1`) touches the Tier C files `apps/worker/src/pick-card.ts` and `apps/worker/src/pick-card-cases.ts`. Griff approved it in the executor's session in these words: "I approve applying WORK-2026121705-worker.patch sha256 1c4759a9c2bfda962bcb86f497f32c35a22858a02008b7dd6d75122360a408e1 to apps/worker/src/pick-card.ts and apps/worker/src/pick-card-cases.ts, and nothing else." The lane started as a singleton under Griff's "I approve WORK-2026121705 as a singleton lane". See `diff-summary.md`.

## ASSERTIONS:

Test names are in `apps/api/src/recap-card-cases.ts` unless another file is named. Each was read in the file at 7c0871453.

- [x] **A pick card edit replaces the text:** the payload's keys are exactly `allowed_mentions`, `attachments` and `embeds`; `embeds` is empty; there is no content, flags or components. Test (`apps/worker/src/pick-card-cases.ts`): "pick cards: one edit of that message replaces the text with one image and its alt text".
- [x] **The pick card post, receipt and row are unchanged with cards on and off.** The existing test "pick cards: the text post, receipt and row are the same with cards on and off" passes unchanged.
- [x] **A one-capper recap edit replaces the text with one plain attachment** (`embeds: []`). Test: "recap cards: one capper gets one card, which replaces the posted text in one edit".
- [x] **Several images each get an image-only embed,** with attachments `recap-1.png` onward. Test: "recap cards: several cappers get a summary, then one card each, best units first".
- [x] **A recap of several messages:** all post, page 1 is edited, then pages 2 and later are deleted in order. Test: "recap cards: a recap of several messages gets its images on the first, after all have posted".
- [x] **Recap text, receipts and rows are the same with cards on and off,** apart from the edit and the deletes. Test: "recap cards: text, receipts and rows are the same with cards on and off, except the edit and deletes".
- [x] **A failed edit deletes nothing,** so the text stays whole. Test: "recap cards: a failed edit deletes nothing".
- [x] **A stop turned on after the edit deletes nothing.** Test: "recap cards: a stop turned on after the edit deletes nothing".
- [x] **Each delete is sent once.** A failed one is not retried, the next goes ahead, and deletes past their time limit stop. Tests: "recap cards: a failed delete is not retried and does not stop the next one", "recap cards: deletes past their time limit stop, and none is sent again". A one-message recap sends no delete: "recap cards: one message means no delete and no delete fields in the log".
- [x] **Type-check, lint, the full tests and the PR's CI pass:** CI `verify` passed on 7c0871453 (run 50297054228, job 155143136093), and its log shows the new and renamed tests `ok`.
- [ ] **Not shown:** a run against real Discord, or in the built image. Discord's handling of `embeds: []`, of image-only embeds and of DELETE is shown only against the fake Discord in the tests. The look in Discord was shown to Griff as mock-ups made with the real card code, not as a live post.

## EVIDENCE:

### Local, clean Windows copy of 7c0871453

This was a detached worktree of the PR branch with both patches applied. Its five code files are byte-identical to the lane commit 7c0871453 (git blob ids compared file by file). There was no `local.env` and no database.

```text
apps/api/src/recap-service.test.ts      ℹ tests 120 ℹ pass 120 ℹ fail 0
apps/worker/src/worker-runtime.test.ts  ℹ tests 139 ℹ pass 139 ℹ fail 0
pnpm lint                               rc=0
pnpm type-check                         rc=0
pnpm build                              rc=0
pnpm test:production-post-migration     ℹ tests 14 ℹ pass 14 ℹ fail 0
pnpm --filter @unit-talk/smart-form verify  ℹ tests 250 ℹ pass 250 ℹ fail 0
pnpm verify:commands                    rc=0
```

Disclosed:
- **One timing test failed once.** "pick cards: work that fails after its time-out never ends the process" failed in one run of `worker-runtime.test.ts` that overlapped preflight's own full test run on the same laptop: 139 tests, 138 pass, 1 fail. Run alone, it passed 2 of 2 times without the worker patch and 2 of 2 with it. The whole file then passed 139 of 139, as above.
- **`pnpm verify:static` did not run end to end locally.** It stops at `env:check` ("Missing env file: local.env"). CI writes a dummy `local.env` for that step, and the executor is not to create env files. The other steps ran one at a time, as above, plus `ci:db-client-boundary`, `ops:sync-check`, `ops:system-alignment-check` (PASS) and `ops:automation-coverage-check` (PASS, executable-wiring PASS), which ran before the stop.
- **`pnpm test` on Windows failed one test this change does not touch:** `apps/worker/src/healthcheck.test.ts`, "a switched-off worker stays up…", with `ERR_UNSUPPORTED_ESM_URL_SCHEME`. It fails the same way with both patches reversed (16 tests, 11 pass, 1 fail), and it passes on Linux in CI (`ok 16` in job 155143136093).

### PR CI on 7c0871453 (run 50297054228)

```text
verify (job 155143136093):                                         success
Fresh install + live suites (job 155141340608):                    success, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 155141340598):   success, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 155141340490):                    success
Upgrade leg catches a breaking migration (mutation) (job 155141340274): success
```

From the `verify` log:

```text
ok 33 - pick cards: one edit of that message replaces the text with one image and its alt text
ok 35 - recap cards: text, receipts and rows are the same with cards on and off, except the edit and deletes
ok 39 - recap cards: deletes past their time limit stop, and none is sent again
ok 16 - a switched-off worker stays up, stays healthy under the deployed probes and calls nothing
```

The database is the temporary one on the runner. This lane adds no migration and no database test.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 7c0871453a1ccf51b9e050649dc10500200821ea (run 50297054228, job 155143136093), together with all four database jobs. It was not run locally end to end; the local steps are listed above.

## Runtime Verification

Runtime evidence is the CI database jobs on 7c0871453a1ccf51b9e050649dc10500200821ea, plus the API and worker tests against in-memory data and a fake Discord. There was no container check or live Discord run. No service was deployed or restarted, no Discord message was posted, edited or deleted, no switch was released, and neither staging nor production was read or changed.

## Merge SHA Binding

Merge SHA: `9ad3e6fa154ca8c22849358698f7f48f23304d22`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1971
