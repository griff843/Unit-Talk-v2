# PROOF: WORK-2026121511

MERGE_SHA: 7d143d4e2deaf492f516cd3cb7bcc5635abffa0b

Issue: WORK-2026121511
Tier: T1
result: pass
Verified source commit: d0263a0d35f0a150229fa2390c03155dd465d822
Hosted staging: NOT RUN (runs on `main` after the merge)
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)

## ASSERTIONS:

- [x] **On a real database:** a pick built from two verified teams settles on their game on its date, not on their game two days later.
- [x] **On a real database:** two games between those teams on one day settle nothing, and the pick stays open.
- [x] **On a real database:** a threes prop settles, and a first-half moneyline is held.
- [x] **On a real database:** a game whose SGO team id is not in our catalog saves no team or game result. Once the id matches, each team gets its signed margin.
- [x] **On a real database:** a changed score keeps the stored result and is recorded once, not once per poll.
- [x] The code is exactly the independently reviewed patches, plus one reviewed patch that adds two tests.
- [ ] **Not proven here:** the full suite on this commit (PR CI), hosted staging, real SGO replies, SGO's real team ids, and that the ops webhook reaches a person.
- [x] **Every rule AC11 and 1512-AC7 name has a test that fails when it is removed.** 61 of 69 deliberate breaks fail a named test. The other 8 were ruled harmless by the independent reviewer. See below.

## EVIDENCE:

### Real database: a temporary one on the GitHub runner

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49715259720, "Ephemeral DB proof", on d0263a0d35f0a150229fa2390c03155dd465d822. It was started by hand on a temporary branch holding this commit, before it was pushed to the PR. All four of its jobs passed. The database was at 127.0.0.1 on the runner. No staging, no production, no SGO call.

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
| Local, no credentials | Focused tests and the deliberate breaks. See below |
| Hosted staging | **Nothing yet.** Runs on `main` after the merge |
| Production | Nothing, by design |

### Independent review

The aos-workforce session approved all three patches, with no required finding left:

- Parts 1 and 2: sha256 `481245b46fb1d2d5b22da3f1c7483fb96e558618fd778cfb52064f2eecc6abe6`
- Part 3: sha256 `7474b6fecef9e0adb622f0162e332ccb343227c8ed22ec4c1fc3b9942169f100`
- Two added tests, no product code: sha256 `a753621bec013da7d95fce4377bca4f391325fe287be0c5a89fb937df1a6f1e9`

The first two, applied in order to main `6ef182c40a12bdfa1306aa796347d253a388c264`, they give tree `381029de41e176f75aae5bc57457dbecc67ee93d`. The verified source commit differs from that tree only in the two added tests, the order, the lane files and the proof files.

### Rules broken on purpose

Each break removes or bypasses one rule, then runs the tests that cover that file. "Caught" means a named test failed.

| Part | Breaks | Caught |
|---|---|---|
| Part 3 (T-AC1, 3, 4, 5, 6, 9) | 20 | 20, on the final patch |
| Parts 1 and 2 (AC11, 1512-AC7) | 69 | 59 on the first run, 61 after two tests were added |

The first run for Parts 1 and 2 was on 0b7d986468c3238aa11d9fe8f293bfb548d613cc, which has the same product code as the verified source commit. With no break, every test file passed.

| Rule | Breaks | Caught, with the two tests |
|---|---|---|
| Date | 8 | 8 |
| Two teams | 9 | 8 |
| Single match | 1 | 1 |
| Line | 5 | 5 |
| AC7, prop keys | 5 | 5 |
| AC8, moneyline names | 7 | 5 |
| AC9, picks already saved as `moneyline` | 3 | 3 |
| 1512-AC1, team links | 5 | 4 |
| 1512-AC2, margins and scores that disagree | 10 | 10 |
| 1512-AC4, changed scores | 8 | 8 |
| 1512-AC5, half and quarter props | 4 | 4 |
| Reasons counted in the grading report (not named by AC11) | 4 | 0 |

Two breaks that survived the first run were real gaps, and each now has a test that fails:

```text
caught | AC11 two-team: home team not compared | WORK-2026121511: the two-team check refuses a game with one other team
caught | AC8 shadow submission skips the rule | WORK-2026121511: a shadow submission keeps the name of a moneyline on part of a game
```

The author's session ran the breaks. The reviewer traced the 8 that still survive in the code, ran nothing, and ruled them harmless:

- **Home/away filter when finding a game (1).** The chosen game is checked again by a rule whose breaks are caught. The worst case is a pick held that could have settled.
- **Four reasons in the grading report.** The list only feeds a count that nothing reads. It does not decide whether a pick stays open.
- **AC8 in Smart Form validation (2).** That code only looks for player props and totals, so a real moneyline name gives the same answer either way.
- **One team on both sides of a game (1).** The database allows only one link per team and game.

## Verification

These ran on copies without credentials. Except for the last two rows, they ran before this lane opened, without the two added tests.

| Check | Version | Result |
|---|---|---|
| Six changed test files (aos-workforce) | Parts 1 and 2 | 159, 183, 113, 11, 22 and 124 tests pass |
| API and ingestor type-check (aos-workforce) | Parts 1 and 2 | pass |
| `ingestor.test.ts` | All three parts | 127 of 127 pass |
| `results-resolver.test.ts` | All three parts | 24 of 24 pass |
| ESLint on changed files and ingestor type-check | All three parts | pass |
| `grading-service.test.ts` and `submission-service.test.ts` | The verified source commit's code and tests | 293 of 293 pass |
| ESLint on those two files and API type-check | The verified source commit's code and tests | pass |

**Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` and the temporary-database suites on the PR head.

`tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: Verdict PASS

## Known limits

- **Older picks without a date** may already carry an older game's id and could still settle on it. They must be listed and settled by hand before the deploy. That list is a production read and needs Griff's approval.
- **Old wrong team links are not removed.** Their games are held and settled by hand. So are results still held after 48 hours.
- **All 30 NBA team ids** must match SGO's first real data before any settlement is turned on.
- **NHL games that could have ended in a shootout** get no game result.
- **Postponed games** stay open for hand settlement.

## Merge SHA Binding

Merge SHA: `7d143d4e2deaf492f516cd3cb7bcc5635abffa0b`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1945
