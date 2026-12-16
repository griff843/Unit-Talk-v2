# PROOF: WORK-2026121522

MERGE_SHA: dcbf09bf44a91380261dbea4c81361a637a5b027

Issue: WORK-2026121522
Tier: T1
result: pass
Verified source commit: a6a683356c8c902d1f9e873768d89a57afe23d9b
Hosted staging: NOT RUN (runs on `main` after the merge)

## ASSERTIONS:

- [x] A current price is saved only with a line from the same source. Without one it is dropped and counted.
- [x] A spread is one row from the home side, and reads back as one offer per team with that team's line and price.
- [x] **On a real database:** only a current price reaches `provider_offer_current`; open and close prices go to history.
- [x] A team total never replaces the game total.
- [x] A book that starts losing too many prices sends one message, and one when it recovers. A restart repeats neither. Ingestion never waits for the webhook or fails with it.
- [x] An unchanged board gives no line-movement alert, whatever lines the books have.
- [x] The ingestor refuses to start while the provider-offer staging mode is not `off`.
- [ ] **Not proven:** hosted staging, SGO's live field names, and that the ops webhook reaches a person.

## EVIDENCE:

### Real database: CI's temporary database

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49692738207, job "Fresh install + live suites", on a6a683356c8c902d1f9e873768d89a57afe23d9b. Lines from the uploaded log of `apps/api/src/t1-proof-work-2026110705-provider-offer-reader-live.test.ts`:

```text
ok 3 - WORK-2026121522 live: only live prices reach provider_offer_current, and a stored spread reads back as one offer per team
# {"eventId":"work1522-ephemeral-fresh-49692738207-1-29b84d02","historyRows":5,"currentRows":2,"spread":[["home-team",-2.5,-112],["away-team",2.5,-108]]}
# tests 3
# pass 3
# fail 0
# skipped 0
```

- The test writes five invented prices for one game: a prop and a spread, each with its current price, plus three open or close prices.
- All five are in history. Only the two current ones are in `provider_offer_current`.
- The stored spread reads back as home -2.5 at -112 and away +2.5 at -108.
- It deletes its rows afterwards and fails if either delete fails.
- The same suite passed in the "Upgrade from production schema + live suites" job of that run: 3 tests, 3 pass, 0 fail, 0 skipped.

### Checks that ran where

| Where | What |
|---|---|
| Local, no credentials | `pnpm verify:static`, below. The real-database case skips there |
| CI temporary database | The real-database case, above |
| Hosted staging | **Nothing yet.** The same suite runs there on `main` after the merge |
| Production | Nothing, by design |

### Rules broken on purpose

Each of 40 rule breaks failed a named test. 22 of them, covering everything that changed after the first review, ran on the final product code. The other 18 ran on the version before it, and the code they break has not changed since. None were repeated in this lane.

### Independent review

The aos-workforce session approved the product patch, sha256 `720444a8e11189e5ab1fe27e2d29c5718aefd2c38f267b2a84c482833ed91992`, with no findings left. The diff of the verified source commit has the same checksum.

## Verification

`pnpm verify:static` ran as one command on the tree of a6a683356c8c902d1f9e873768d89a57afe23d9b (`81692c4d32eabd7654a37b3f70606d2f6427b1db`), in a copy with no credentials. `env:check` needs a `local.env`, so the copy's was made from `.env.example`, with the Supabase and SGO keys blank.

```text
pnpm verify:static
exit 1 | tests 8898, pass 8878, fail 1, skipped 18
```

Everything before the last command in `pnpm test` passed: the boundary, sync, alignment and automation checks, `env:check`, lint, type-check, build and every earlier test group. The one failure was `owner-accepted: oversized download produces MATCHUP fallback`, in `packages/presentation-cards/src/asset.test.ts`. It requires the fallback within 500 ms, and the laptop was busy, so timing is the likely cause, not a proven one. This change does not touch that package.

That command and every step after it were then run in the same copy, with no code change:

```text
exit 0 | pnpm test:presentation-cards             (tests 59, pass 59, fail 0, skipped 0)
exit 0 | pnpm test:production-post-migration      (tests 14, pass 14, fail 0, skipped 0)
exit 0 | pnpm --filter @unit-talk/smart-form verify (tests 249, pass 249, fail 0, skipped 0)
exit 0 | pnpm verify:commands
```

**Two earlier runs did not finish:**

- The first was started by mistake in the lane worktree, whose `local.env` holds real credentials. It was stopped about a minute later, during the first step, a source scan. No test had run and `env:check` had not started. That `local.env` is the control checkout's own file, through a hard link. The PM checked that it points at staging, not production. The author did not open it.
- The second ran in the copy and stopped at `env:check`, because the copy had no `local.env` yet.

| Command | Result |
|---|---|
| `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` | Verdict: PASS |
| `pnpm verify` | Runs in PR CI. Only `verify:static` was run locally |
| `pnpm test:db` | Runs in PR CI on the temporary database. Not run locally |

**CI reruns:** [run 49693437952](https://github.com/griff843/Unit-Talk-v2/actions/runs/49693437952), on head `f31e4b42e60ae8cdfd8837e753d71c61d8011bd6`, needed three full attempts with no change between them. Attempt 1 failed in "Cancellation-recovery drill" because port 54322 was already in use. Attempt 2 failed in "Upgrade from production schema + live suites" because `apps/api/src/t1-proof-risk-score.test.ts` did not pass on the production code (2 tests, 1 pass, 1 fail). That suite is the known flaky test; this is the most likely cause, not confirmed. Attempt 3 passed in full.

## Known limits

- SGO's field names come from our docs, not a live reply. A different name makes offers go missing and sends the warning.
- The warning levels, 5% to start and 2.5% to recover, are proposals. There was no live data to set them.
- Stored rows are not repaired. A current row with a wrong line stays until SGO writes it again.
- `clv-service.ts` still refuses closing-line value for spreads. That is a later order.

## Merge SHA Binding

Merge SHA: `dcbf09bf44a91380261dbea4c81361a637a5b027`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1943
