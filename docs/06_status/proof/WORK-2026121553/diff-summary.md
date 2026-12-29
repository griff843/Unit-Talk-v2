# Diff summary: WORK-2026121553

MERGE_SHA: 0b9c4269db3f4355bf62ffc2edb29c4cf6f1abd9

PR: https://github.com/griff843/Unit-Talk-v2/pull/1958
Verified source commit: 39715bba83d92934a0c4fcd6f674ea22ac8bf52d

Our own card on published picks, switched off. 145 files, 5502 insertions(+), 102 deletions(-), not counting anything under `docs/06_status`. 125 of those files are the 124 team logos and their list.

| File | Change |
|---|---|
| `apps/worker/src/pick-card.ts` | New. After a pick is posted and its receipt is saved, draws the card and adds it to that post with one edit. One try, no retry |
| `apps/worker/src/runner.ts` | Calls that step after a sent pick, and reads the switch |
| `apps/worker/src/index.ts` | Loads the step only when `UNIT_TALK_PICK_CARDS_ENABLED` is exactly `true`, and adds its time to the loop watchdog's startup check |
| `apps/worker/src/pick-card-preview.ts` | New. The one-time preview command. Nothing runs it on its own |
| `apps/worker/src/pick-card-cases.ts`, `apps/worker/src/worker-runtime.test.ts` | 40 new tests, and the line that loads them |
| `packages/presentation-cards/src/official-pick.ts`, `official-pick-samples.ts`, `team-logos.ts` | New. The card, its samples and the team list |
| `packages/presentation-cards/src/asset.ts`, `render.ts`, `types.ts`, `index.ts` | Options the new card needs. Other users keep today's behavior |
| `packages/presentation-cards/src/official-pick.test.ts`, `team-logos.test.ts`, `asset.test.ts` | Tests |
| `packages/presentation-cards/assets/teams/` | 124 team logos and the list with their checksums |
| `Dockerfile`, `apps/worker/package.json`, `apps/worker/tsconfig.json`, `pnpm-lock.yaml` | The worker depends on the card package, and its image names the card fonts |
| `docs/06_status/proof/WORK-2026121553/submission-to-worker.proof.ts` | One-time evidence: a real submission followed to the card |

For PR 1958 only, the PM accepted the memory result over 20 starts (1 MB more than main) in place of the order's five-start rule, which the last run did not meet (12.5 MB). Decided 2026-12-16.

No migration, permission, target, kill switch or text-post change.
