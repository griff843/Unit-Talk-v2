# PROOF: WORK-2026121511

MERGE_SHA: pending merge

Issue: WORK-2026121511
Tier: T1
result: pass
Verified source commit: 4bb54a2742dae715f32c0f01ebbff011134237c5
Hosted staging: NOT RUN (runs on `main` after the merge)
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)

## ASSERTIONS:

- [x] **On a real database:** a pick built from two verified teams settles on their game on its date, not on their game two days later.
- [x] **On a real database:** two games between those teams on one day settle nothing, and the pick stays open.
- [x] **On a real database:** a threes prop settles, and a first-half moneyline is held.
- [x] **On a real database:** a game whose SGO team id is not in our catalog saves no team or game result. Once the id matches, each team gets its signed margin.
- [x] **On a real database:** a changed score keeps the stored result and is recorded once, not once per poll.
- [x] The code is exactly the independently reviewed patches.
- [ ] **Not proven here:** the full suite on this commit (PR CI), hosted staging, real SGO replies, SGO's real team ids, and that the ops webhook reaches a person.
- [ ] **Not repeated on the final version:** the deliberate rule breaks for Parts 1 and 2. See below.

## EVIDENCE:

### Real database: a temporary one on the GitHub runner

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49711375965, "Ephemeral DB proof", on 4bb54a2742dae715f32c0f01ebbff011134237c5. It was started by hand on this branch, before the PR. All four of its jobs passed. The database was at 127.0.0.1 on the runner. No staging, no production, no SGO call.

```text
Fresh install + live suites
Suites: 36 · pass 36 · fail 0 (pinned to staging 0) · all-skipped 0 · partly-skipped 0
Tests: 256 · pass 256 · fail 0 · skipped 0
Upgrade from production schema + live suites
Suites: 36 · pass 36 · fail 0 (pinned to staging 0) · all-skipped 0 · partly-skipped 0
Tests: 256 · pass 256 · fail 0 · skipped 0
```

From the uploaded log of `apps/api/src/t1-proof-utv2-1886-settlement-batch.test.ts`, the same in both jobs:

```text
ok 6 - WORK-2026121511 live: a pick built from two teams settles on their game that day
ok 7 - WORK-2026121511 live: two games that day settle nothing
ok 8 - WORK-2026121511 live: a threes prop settles, and a first-half moneyline is held
# tests 8
# pass 8
# fail 0
# skipped 0
```

From the uploaded log of `scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts`, the same in both jobs:

```text
ok 7 - WORK-2026121512 live: each team gets a signed margin, and a changed score is recorded once
# tests 7
# pass 7
# fail 0
# skipped 0
```

The case named WORK-2026121512 belongs to Part 2 of this order, which was once its own order. It also covers Part 3's held game.

**Row counts:** these cases don't print counts. The counts in `evidence.json` are what each passing test asserts after reading the rows back.

### Checks that ran where

| Where | What |
|---|---|
| GitHub runner, temporary database | The live suites, above |
| PR CI | `pnpm verify`, which includes lint, `pnpm type-check`, build and `pnpm test`, and the live suites again. Not finished when this was written |
| Local, no credentials | Focused tests, before this lane opened. See Verification |
| Hosted staging | **Nothing yet.** Runs on `main` after the merge |
| Production | Nothing, by design |

### Independent review

The aos-workforce session approved both patches, with no required finding left:

- Parts 1 and 2: sha256 `481245b46fb1d2d5b22da3f1c7483fb96e558618fd778cfb52064f2eecc6abe6`
- Part 3: sha256 `7474b6fecef9e0adb622f0162e332ccb343227c8ed22ec4c1fc3b9942169f100`

Applied in order to main `6ef182c40a12bdfa1306aa796347d253a388c264`, they give tree `381029de41e176f75aae5bc57457dbecc67ee93d`. The verified source commit differs from that tree only in the order, the lane files and the proof stubs.

### Rules broken on purpose

| Part | Result |
|---|---|
| Part 3 (T-AC1, 3, 4, 5, 6, 9) | 20 of 20 breaks failed a named test, on the final patch |
| Part 1, game matching (AC11) | 19 of 22 caught on an earlier version. The three missed were the two-team count, the identity reasons that keep a pick open, and the home/away filter. The code changed after that, and the set was not repeated on the final version |
| Part 1, moneyline names (AC8) | Breaking the rule, or bypassing it in grading or submission, failed a named test. Bypassing it in Smart Form validation failed none. The reviewer found that harmless, because that code only looks for totals and player props |
| Part 2 (1512-AC7) | 15 of 19 caught on an early version. Tests were added for the misses. On the next version 6 of 7 were caught, and the seventh after one more test. The whole set was not repeated on the final version |

The Part 1 and Part 2 rows come from helper checks started by the author's session, not from the independent review.

## Verification

These ran on copies without credentials, before this lane opened. The 17 changed code and test files in the last copy are identical to the verified source commit.

| Check | Version | Result |
|---|---|---|
| Six changed test files (aos-workforce) | Parts 1 and 2 | 159, 183, 113, 11, 22 and 124 tests pass |
| API and ingestor type-check (aos-workforce) | Parts 1 and 2 | pass |
| `ingestor.test.ts` | All three parts | 127 of 127 pass |
| `results-resolver.test.ts` | All three parts | 24 of 24 pass |
| ESLint on changed files and ingestor type-check | All three parts | pass |

**Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` and the temporary-database suites on the PR head.

`tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: Verdict PASS

## Known limits

- **Older picks without a date** may already carry an older game's id and could still settle on it. They must be listed and settled by hand before the deploy. That list is a production read and needs Griff's approval.
- **Old wrong team links are not removed.** Their games are held and settled by hand. So are results still held after 48 hours.
- **All 30 NBA team ids** must match SGO's first real data before any settlement is turned on.
- **NHL games that could have ended in a shootout** get no game result.
- **Postponed games** stay open for hand settlement.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
