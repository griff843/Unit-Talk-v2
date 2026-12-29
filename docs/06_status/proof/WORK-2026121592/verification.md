# PROOF: WORK-2026121592

MERGE_SHA: bba61924e7f88688910bdc86f95a9e7819553028
ASSERTIONS: 19
EVIDENCE: docs/06_status/proof/WORK-2026121592/verification.md, docs/06_status/proof/WORK-2026121592/diff-summary.md, docs/06_status/proof/WORK-2026121592/runtime-health.json, docs/06_status/proof/WORK-2026121592/evidence.json

Issue: WORK-2026121592
Tier: T1
result: pass
Verified source commit: 201394813ddbced4609bbee8b9779848f571afaf
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED. This change creates no `recap-cards` switch row; cards stay off wherever that row is missing. No database was read to check whether one exists.

## Summary

After the recap text posts, the API can add one edit with picture cards: a summary card, then one card per capper. A missing, killed or unreadable `recap-cards` switch row means text only, and the card package is not loaded. The code is the reviewed patch (sha256 `cb17f5e6ba7d98b55e16e12ed1a256ec7b5338e8b88de35e6355b530fcd85f89`) applied unchanged, plus three lockfile lines. A second commit adds five tests and changes no other file.

### Files changed since the code commit

`git diff --name-only f5f5bd7b225c09fff696006be7b57a4318633da6 201394813ddbced4609bbee8b9779848f571afaf`:

```text
apps/api/src/recap-card-cases.ts
packages/presentation-cards/src/recap-cards.test.ts
```

Against the container check's branch tip `0553262ee7e8822ea34a1ae19b243d536e136fbc`, `git diff --name-only 0553262ee 201394813 -- . ':!.github' ':!docs/06_status' ':!.ops'` lists the same two test files and nothing else. Every file the container check measured is byte-identical to this head.

`recap-card-cases.ts` is imported only by `apps/api/src/recap-service.test.ts` (`git grep recap-card-cases 201394813`). The build compiles it into `dist` with the rest of `src`, but nothing loads it at run time.

## ASSERTIONS:

Test names are in `apps/api/src/recap-card-cases.ts` unless another file is named.

- [x] **Switch missing, killed or unreadable, or no switch repository:** the requests of main and no card code. Tests: "a … switch row keeps the requests of main and loads no card code" (each state), "no switch row in the real in-memory table means no cards", "without a switch repository there are no cards", and "the service loads no card code by itself".
- [x] **Switch released: text first, then one edit,** for one capper, several, weekly and monthly. Tests: "one capper gets one card, added to the posted text by one edit", "several cappers get a summary, then one card each, best units first", "weekly and monthly get the summary card only, also for one capper".
- [x] **Switch killed after the text:** no edit. Test: "the switch killed while drawing means no edit".
- [x] **The switch route** accepts `recap-cards` and still refuses an unknown name. Test: "the switch route accepts recap-cards and still refuses an unknown name".
- [x] **Every "text only" case has a test** where the text posts and no edit is sent:
  - the TEXT_ONLY table: a void, a correction, a correction saved after the window closed, a missing stake, missing odds, no capper id, a capper without a saved name, two cappers with one shown name, a parlay, unknown teams, the result limit, a stop;
  - "when an earlier run posted page 1, the run that posts page 2 adds no images";
  - "more than 10 images, or more than 12 cappers on a summary, keep the recap text only";
  - the time limits: "drawing past its time limit leaves the text alone" and "image work that never ends turns cards off until a restart";
  - new in this lane's second commit: "a card that does not fit keeps the recap text only, with no edit", "an image over 800 KB keeps the recap text only, and exactly 800 KB is still sent", "any one of the ten images failing keeps the recap text only, with no edit" (the drawing throws, the PNG encoding fails, the first image fails, the tenth fails).
- [x] **A stop after the text, or a failed, refused or slow edit:** no edit, or nothing sent twice. Tests: "a stop turned on after the text means no edit", "a refused edit is not retried, and a second run posts and edits nothing", "an edit past its time limit is given up and never sent again".
- [x] **A second run or a restart mid-drawing posts and edits nothing.** Test: "after the API stops in the middle of drawing, the next run posts and edits nothing".
- [x] **A recap of several messages:** all post, then the first gets the images. Test: "a recap of several messages gets its images on the first, after all have posted".
- [x] **Two card steps at once draw one after the other.** Test: "two card steps at once draw one after the other".
- [x] **The scheduler and the API route** both find the saved capper name. Tests: "the scheduler path finds the saved capper name on the card" and "the API route path finds the saved capper name on the card".
- [x] **Cards match the text's record, units and ROI,** on unrounded numbers. Tests: "ROI is worked out from unrounded numbers, in the text and on the card", and in `recap-cards.test.ts` "recap totals add unrounded numbers and round once".
- [x] **The counts tested:**
  - 1 capper and several cappers: the tests above;
  - 9 cappers: the 10-attachment case in the "more than 10 images" test, and the container check's 9 cappers × 10 picks;
  - 10 cappers on a daily recap: `too-many-images`;
  - 12 cappers on a weekly recap: one edit;
  - 13 cappers: `too-many-cappers`, and in `recap-cards.test.ts` "a summary takes 1 to 12 cappers, and a capper card at most 10 rows";
  - 10 picks on one card: new test "a capper card with exactly 10 rows draws in full, with nothing overlapping" in `recap-cards.test.ts`;
  - 11 and 21 picks: "11 and 21 picks for one capper get two and three cards, each with the full totals";
  - the longest prop: new test "the longest prop draws on a capper card in full, with nothing overlapping" in `recap-cards.test.ts` (Shai Gilgeous-Alexander, Points + Rebounds + Assists, alone, ten times, and beside accented props);
  - two spellings of one capper: the TEXT_ONLY case "two cappers with one shown name";
  - a Track Only void: "a void on a Track Only pick does not stop the cards".
  The capper counts are as identified by ut-presentation (2026-12-17); I read the test names above in the file.
- [x] **No text overlaps, by measured text boxes,** for capper cards: the two new tests check every box is inside the card and no two overlap, for 10 rows and for the longest prop. **Not shown by a test for the summary card.** For the summary, the evidence is visual: ut-presentation's review of run 2's cards (below), and run 3's 0.000% match to those reference images.
- [x] **The pick card is unchanged** (laptop check, not CI). The lane's only change to `official-pick.ts` adds `export` to `Drawing`, `picture` and `glow`. ut-presentation drew all 28 pick card samples with main `c17a538de`'s `officialPickCard` and with this lane's, in one process, and got `samples 28 drawn 28 identical 28 different 0`: the same SVG and alt text, byte for byte. Record: `WORK-2026121592-pick-card-unchanged-check.md` in the PM's notes, sha256 `7e5b9a297490d5249151750334a56fcacdf8e3c4034f68aebd25de49e89711d5`. That check had no player photo. The photo path was exercised by the earlier WORK-2026121553 proof run 49965002527, cited at the PM's direction. I did not rerun it.
- [x] **Final cards beside the approved samples** (a review, not an automated test). ut-presentation compared run 2's `on-1` cards with the approved samples of 2026-12-16 and reports, in their words, summarised:
  - the data differs on purpose: 9 cappers × 10 picks, against the sample's 3 cappers;
  - the real cards have no "SAMPLE, NOT REAL RESULTS" label;
  - the summary drops its large background mark behind a 9-row table, as the layout does;
  - otherwise the layout, fonts, colors, logos, rows and number formats are the same;
  - griff843's card, worked out by hand: −2.5142u on 16.5u risked = −2.51u, −15.24%, as drawn.

  Pairs: `001-01.png` (summary) beside `2a-several-summary.png` (sha256 `7496fee7004b51c3fef8cf409c9438bd22853c060773dd0a9840b237d5ac8ee9`), and `001-04.png` (griff843) beside `2b-several-griff843.png` (sha256 `84e7166a26c44e1ca74b8bbd798b72bd1ce393d0c5f6910bfa428babf65d299f`). Run 2's cards became the container check's references `01.png` (`f0c8136c37b05172e329c78d19786468aa72e3e188a6413d1a51e13296f90c0b`) and `04.png` (`b62f0eed69a71d400907c6a18887759067a7a95dac3905f0bc85d674d0ed0b91`). Run 3's cards matched them at a worst 0.000% of pixels. I did not download run 3's artifact to compare its files byte for byte. The images are not in this proof folder, because the order's file scope allows only the four proof files. Nothing outside the expected differences was reported, so nothing went to Griff on this point.
- [x] **Breakages make a named test fail,** as reported by others, not rerun by me:
  - aos-workforce's code review of the patch (2026-12-17): eight of nine breakages caught (the switch row treated as on, the corrections check removed, no switch read before the edit, no stop read before the edit, the route refusing `recap-cards`, two card steps at once, the edit sent twice, and corrects_id with the row-count check). The ninth, a partial earlier post, led to the "earlier run posted page 1" test now in the code.
  - ut-presentation, for the five new tests: removing `if (!card) throw new TextOnly('not-drawn')` fails (c) and (e); removing the 800 KB check fails (d); writing it as `>=` fails (d) on exactly 800 KB; moving the result column onto the bet text, pushing the units past the edge, or squeezing the rows fails the two layout tests.
- [x] **Type-check, lint, tests and the PR's CI pass:** `verify` passed on `201394813` (run 50038680422, job 154257706017), and its log shows the five new tests ok.
- [x] **The container check** passed every limit on its third run. Figures below and in `runtime-health.json`.
- [ ] **Not shown:** a measured-box overlap test for the summary card (visual evidence only, above); a pick card with a player photo in this lane's check (cited from WORK-2026121553's run instead).

## EVIDENCE:

### Local, in the lane's worktree (WSL Ubuntu 24.04, on 201394813 before the commit)

No database. `local.env` is in the worktree but gitignored, and these runs read no connection. Run from the repo root.

```text
packages/presentation-cards/src/recap-cards.test.ts  # tests 6 # pass 6 # fail 0 # skipped 0
apps/api/src/recap-service.test.ts                   # tests 114 # pass 114 # fail 0 # skipped 0
ok 40 - recap cards: a card that does not fit keeps the recap text only, with no edit
ok 41 - recap cards: an image over 800 KB keeps the recap text only, and exactly 800 KB is still sent
ok 42 - recap cards: any one of the ten images failing keeps the recap text only, with no edit
ok 5 - a capper card with exactly 10 rows draws in full, with nothing overlapping
ok 6 - the longest prop draws on a capper card in full, with nothing overlapping
$ npx eslint apps/api/src/recap-card-cases.ts packages/presentation-cards/src/recap-cards.test.ts
eslint ok (2 files)
$ pnpm type-check
type-check rc=0
```

On the code commit `f5f5bd7b2`, the card package's tests passed 122/122 in 9 files.

### PR CI on 201394813 (run 50038680422)

```text
verify (job 154257706017):                                     success
Fresh install + live suites (job 154255361809):                success, PASS: all 37 gated baseline suites, 305/305 tests
Upgrade from production schema + live suites (job 154255362519): success, 37 suites, 305/305 tests
Cancellation-recovery drill:                                   success
Upgrade leg catches a breaking migration (mutation):           success
```

The database is the temporary one at 127.0.0.1 on the runner. This lane adds no migration and no database test. On the code commit, the mutation job failed before any test with `failed to set up container networking` (run 49995580780); that head is superseded.

### Container check (run 50031328384, built API image, artifact 17106388409)

Griff approved the throwaway workflow `.github/workflows/zz-recap-card-image-check.yml` (sha256 `9c7c67ded5af982775fc9fb9849f5e43095552c0b995ef1477bcf1682950bc6a`) on the unmerged branch `test/recap-card-images`, for at most three runs. All three were used:
- run 50004759038: cancelled at its time limit and measured nothing; every API start refused the production settings (fixed in the check's files, v2);
- run 50024499969: every measurement passed, but one `/health` request failed after the API had exited (a race in the check, fixed in v3);
- run 50031328384: every check passed, with the check's files v4 (manifest sha256 `98365674d51af36da0c7fe567d2c832432b9431e2f3823d5ece395a65e58d8a9`).

From run 3's log:

```text
API image: 224 MB, main and this change
10 starts switched on: every image drawn; drawn ms highest 2539, middle 2383 (limit 45000); first image highest 117 ms (limit 10000)
Peak memory: 129.4 of 512 MiB (at least 20% free means at most 409.6)
20 recaps in one process: all 10 images each; own memory highest 111.5 MiB after 6-10, 99.2 after 16-20 (limit 122.7)
/health during those: asked 250, failed 0, over 2 s 0, slowest 80 ms
Fonts: worst 0.000% of pixels against the references (on-1, on-5, on-10, growth 200 cards); without the font setting, 7.147% (caught)
Switched off: text posted, no card step, image library not loaded; 0 image library lines at the real entry file
Middle of 20 starts each: start 4282.5 ms main, 4287.5 this change (+5, limit 500); own memory 64 against 63.65 MiB (-0.3, limit 5)
Extra own memory the cards use, for the 80% rule: 55.3 MiB
```

**Caveat, from ut-presentation:** every container ran with `NODE_ENV=development` and `SYNDICATE_MACHINE_ENABLED=false`, for main and this change alike. Absolute times and memory may differ a little from production, so only the differences against main are limits.

The branch `test/recap-card-images` has not been deleted yet: the deletion was refused by this session's permission check and waits for Griff. It was never merged.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 201394813ddbced4609bbee8b9779848f571afaf (run 50038680422), together with all four database jobs. It was not run locally. The local commands above ran on the same commit.

## Runtime Verification

Runtime evidence is the container check in the built API image (run 50031328384, on 0553262ee7e8822ea34a1ae19b243d536e136fbc, byte-identical in every non-test file to 201394813ddbced4609bbee8b9779848f571afaf) and the CI database jobs on 201394813ddbced4609bbee8b9779848f571afaf. No service was deployed or restarted, no Discord message was posted, no switch was released, and neither staging nor production was read or changed.

## Merge SHA Binding

Merge SHA: `bba61924e7f88688910bdc86f95a9e7819553028`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1961
