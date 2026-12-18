# PROOF: WORK-2026121553

MERGE_SHA: 0b9c4269db3f4355bf62ffc2edb29c4cf6f1abd9

Issue: WORK-2026121553
Tier: T1
result: pass, with one exception. The five-start memory rule was not met, and the PM accepted the 20-start comparison in its place for this PR only
Verified source commit: 39715bba83d92934a0c4fcd6f674ea22ac8bf52d
Code reviewed at: 9195e3a36b0c1dec2807e4b1430fee5674072607
Runs: The container, test and CI runs below were on 0d23d1683ec6ff32cdcfc80184b251ba523e0b65. The product code at 39715bba83d92934a0c4fcd6f674ea22ac8bf52d is identical: the commits after it add only main's lane records and proof files.
PR: https://github.com/griff843/Unit-Talk-v2/pull/1958
Hosted staging: NOT RUN (runs on `main` after the merge)
Deploy: NOT RUN
Cards switched on anywhere: NO

## ASSERTIONS:

- [x] Switched off, the worker sends the same request and saves the same receipt and row, and loads neither the card step, the card package nor the image library.
- [x] Switched on, the text post is byte for byte today's, and nothing is loaded, read or drawn before the receipt is saved.
- [x] A card that fails, is late or is refused leaves exactly one text post with today's receipt. The edit is tried once.
- [x] A worker stopped while drawing or editing doesn't send the pick again.
- [x] The card shows only what the text post was built from. A missing, unclear or contradicted value means no card, and so does an unknown market name.
- [x] Teams and photos are chosen by checked ids, never by name.
- [x] A real Smart Form submission keeps `participantResolution` unchanged to the card.
- [x] The old result, recap, capper and leaderboard cards are pixel for pixel what they are on main.
- [x] In the built worker image at its real limits, every sample gets its card in time, and at least 20% of memory stays free.
- [x] All four service images build and grow by far less than the agreed 40 MB.
- [x] Switched off, the worker starts as fast as on main: 22 ms apart over 20 starts.
- [ ] **The order's memory rule, five starts each, is not met in the last run.** See "Switched off, against main". For PR 1958 only, the PM accepted the memory result over 20 starts (1 MB more than main) in place of the order's five-start rule, which the last run did not meet (12.5 MB). Decided 2026-12-16.
- [ ] **Not proven here:** that Discord accepts the edit and how it looks there, and anything against the real database.

### Each acceptance point of the order

Test names are the ones in the CI log, without their `pick cards:` or `WORK-2026121553` prefix.

| Acceptance point | What shows it |
|---|---|
| Switch off: same requests, receipts and rows, no card | "the text post, receipt and row are the same with cards on and off" |
| Switch on: first request unchanged, drawing only after the receipt | the same test, and "nothing is loaded, read or drawn before the receipt is saved" |
| A card that can't be drawn or added leaves one text post | "a card that cannot be made leaves the text post as it is", "a refused, slow or dropped edit is tried once and leaves the text post" |
| Stopped while drawing or editing: not sent again | "a worker stopped while drawing or editing does not send the pick again" |
| Stop engaged, or its check hangs: no edit | "no edit when the stop is engaged, broken, slow or missing" |
| Edit keeps the text, adds one image with alt text, values match | "one edit of that message, with one image, its alt text and nothing else", "the card says what the text post says, for every bet type" |
| Every bet type, long names, positive and negative odds | 28 sample tests, "every team draws as the pick and on both sides without overlapping", "odds and units read as a member expects" |
| Teams: the three rules and every listed case | "teams come from ids the server checked, then the event, else are unknown", "a picked team is shown only when its id is one of the two", "an old team id is matched by id inside its own event only", "a missing, altered or refused logo leaves the team without one" |
| Player props: every listed photo case | "a confirmed photo is drawn, also when only playerId is saved", "a photo that is not confirmed for this player is never fetched", "an unusable photo gives the name card", "after a slow photo, the drawing starts only when the photo work has finished", "a photo over the source limit and a stand-in picture are refused", "a solid photo gets a frame and a see-through one does not" |
| No text overlaps anything | the 28 sample tests, "text that would have to be cut short means no card" |
| Photos only for props, switched on, after the receipt | "only the confirmed address is fetched, and no drawn card is kept", "nothing is loaded, read or drawn before the receipt is saved" |
| Old cards pixel for pixel as on main | 27 pictures compared, identical |
| A real submission keeps `participantResolution` | `submission-to-worker.proof.ts`, 2 tests |
| 30 NBA, 30 MLB, 32 NFL, 32 NHL logos, with checksums | "the logo list has exactly the 124 teams of four leagues", "every team has its name, code, color, source and an unaltered file", "no logo file is extra or missing" |
| No pick id, "GAME-TOTAL" or "3.00u" | "the card and its alt text carry the same values", "odds and units read as a member expects" |
| `sharp` missing: picks still post | "a package that cannot load is logged once and picks keep posting" |
| Slow drawing never overlaps the next claim; an endless one turns cards off | "the next pick is not claimed until a slow drawing has really finished", "a drawing that never ends turns cards off, once, and picks keep posting" |
| Other target, dry run, simulation, recovered post: no edit | "no edit for a dry run, a stub, another target or an unusable receipt" |
| Next pick waits at most 10 s more, or about 35 s once | "the next pick waits 10 seconds more at most, or about 35 once after a hang" |
| Container: in time, 20% memory free, no growth, right fonts | run 49965002527, below. The largest allowed photo ran past its 1.5 s on the first card, so that card was added without the photo |
| Switch off: card package and image library not loaded | run 49965002527, and "a worker with cards off never loads the card package or sharp" |
| Switch off: at most half a second later | met, 22 ms in the last run |
| Switch off: at most 5 MB more, middle of five starts | **not met in the last run.** See "Switched off, against main" |
| All four images build, at most 40 MB more | 2 MB more each |
| Image checks on GitHub's runners, never on the laptop | all container runs |
| Test names in the CI log, and a break makes them fail | 40 and 55 names, 30 of 30 breaks |
| Type-check, tests, live database proof and PR CI | `pnpm verify` and both temporary-database jobs pass. CI on 39715bba83d92934a0c4fcd6f674ea22ac8bf52d runs after these files are added |
| Preview command: each refusal, second run, unclear send, no database call | five "pick card preview" tests, and the container run beside a live worker |

The lane holds 125 logo files: 124 logos and `team-logos.json`, the list with each team's source and checksum.

## EVIDENCE:

The container run and the test run were on throwaway branches that are not merged. Each held 0d23d1683ec6ff32cdcfc80184b251ba523e0b65 plus only its check files.

### Built images, at the worker's real limits

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49965002527, on a GitHub runner, 256 MB and a quarter of a core. Discord, the photo server and the database were stand-ins.

```text
api before 221 MB after 224 MB growth 2 MB
worker before 221 MB after 223 MB growth 2 MB
ingestor before 221 MB after 223 MB growth 2 MB
discord-bot before 221 MB after 223 MB growth 2 MB
== plain
DONE {"failed":0,"oom":"0","limit":"268435456","now":98,"peak":132,"anon":89,"file":2}
PASS every card was added
NOTE the biggest photo ran past its 1.5 s on the first card: name card drawn
first card 3098 ms; load 996 ms; others max 888 median 215
own memory over 50 cards: cards 11-20 95.9 cards 41-50 86.0
peak 132 MB of 268; own memory max between cards 100
PASS memory does not keep growing
compared 26 worst 0.167%
PASS cards match the stored ones
"id":"prop-photo" "status":"sent" "loadMs":1004 "drawnMs":2209 "bytes":484242 "peak":104
"id":"prop-framed-photo" "status":"sent" "loadMs":1006 "drawnMs":2094 "bytes":403217 "peak":94
"id":"prop-photo" "status":"sent" "loadMs":1094 "drawnMs":2301 "bytes":484242 "peak":98
"id":"prop-framed-photo" "status":"sent" "loadMs":811 "drawnMs":1899 "bytes":403217 "peak":106
"id":"prop-photo" "status":"sent" "loadMs":1004 "drawnMs":2205 "bytes":484242 "peak":95
"id":"prop-framed-photo" "status":"sent" "loadMs":991 "drawnMs":1997 "bytes":403217 "peak":97
"id":"prop-photo" "status":"sent" "loadMs":1089 "drawnMs":2295 "bytes":484242 "peak":104
"id":"prop-framed-photo" "status":"sent" "loadMs":905 "drawnMs":2000 "bytes":403217 "peak":100
"id":"prop-photo" "status":"sent" "loadMs":900 "drawnMs":2203 "bytes":484242 "peak":105
"id":"prop-framed-photo" "status":"sent" "loadMs":902 "drawnMs":1993 "bytes":403217 "peak":105
== healthcheck
DONE {"failed":0,"oom":"0","limit":"268435456","now":92,"peak":141,"anon":83,"file":2}
PASS every card was added while healthchecks ran back to back
PASS at least 20% of memory free at the recorded peak (141 of 268 MB)
== nofont
DONE {"failed":0,"oom":"0","limit":"268435456","now":86,"peak":136,"anon":78,"file":2}
compared 0 worst 0.000%
PASS a run without the font setting is caught
PASS switch off: the card package is not loaded
PASS switch off: no image library in any worker process (0 lines)
PASS control: the marker appears when the package loads
PASS switch on: the real worker starts
== the preview command, in its own container beside the running worker
PASS a second container with the same name is refused
PASS the preview draws five images at its limit
PASS the worker beside it stays up
PASS a second drawing gives the same files
```

The ten `prop-photo` and `prop-framed-photo` lines are ten cold starts with an ordinary photo on the first card. The photo was drawn in all ten.

### Switched off, against main

The order's rule: over five starts each, the middle result uses at most 5 MB more memory and starts at most half a second later.

**The start time meets the rule. The memory result does not meet it as written in the last run.** It was 12.5 MB higher over the first five starts. In the same run, main measured against itself was 11.4 MB higher, so five starts can't tell this change from no change. Each start, on main too, settles near 58 or near 71 MB.

```text
NOTE middle of 5 starts, start, ms: main 7050, this change 7251, difference 201
NOTE middle of 5 starts, own memory, MB: main 58.9, this change 71.4, difference 12.5
NOTE middle of 5 starts, total memory, MB: main 65, this change 78, difference 13
NOTE middle of 5 starts, start, ms: main 7050, main again 7050, difference 0
NOTE middle of 5 starts, own memory, MB: main 58.9, main again 70.3, difference 11.4
NOTE middle of 5 starts, total memory, MB: main 65, main again 77, difference 12
PASS middle of 20 starts, start, ms: main 7090.5, this change 7112.5, difference 22 (limit 500)
PASS middle of 20 starts, own memory, MB: main 63.7, this change 64.75, difference 1 (limit 5)
PASS middle of 20 starts, total memory, MB: main 70.5, this change 71.5, difference 1 (limit 5)
NOTE middle of 20 starts, start, ms: main 7090.5, main again 7046, difference -44.5
NOTE middle of 20 starts, own memory, MB: main 63.7, main again 66.65, difference 3
NOTE middle of 20 starts, total memory, MB: main 70.5, main again 73.5, difference 3
```

Over 20 starts each, the middle results are 1 MB apart. Lines marked PASS use that 20-start comparison, which is wider than the order's.

**Exception, not a pass.** For PR 1958 only, the PM accepted the memory result over 20 starts (1 MB more than main) in place of the order's five-start rule, which the last run did not meet (12.5 MB). Decided 2026-12-16.

Every comparison made, middle of the first five starts, own memory in MB:

| Run | Worker code | Main | This change | Within 5 MB |
|---|---|---|---|---|
| 49947274164 | first version | 58.0 | 71.1 | no |
| 49955797378 | this version, before the review fix | 61.6 | 60.4 | yes |
| 49959095897 | 9195e3a36 | 69.9 | 59.6 | yes |
| 49965002527 | 0d23d1683 | 58.9 | 71.4 | **no** |

The first version was also higher over 25 starts, 71.1 against 61.3 MB (run 49950772944). Its worker loaded the card step while switched off. It no longer does.

**Run 49959095897 ended red, on one line:**

```text
start ms | main n=20 min -197 median 8378 mean 7897.5 max 8671 | new n=20 min 7939 median 8485 mean 8491.8 max 8847 | mean difference 594.3 +/- 867.8 | middle difference 107.0
FAIL start ms mean difference at most 500
own MB | main n=20 min 57 median 69.2 mean 65.2 max 71 | new n=20 min 57.3 median 69.5 mean 65.5 max 72.2 | mean difference 0.3 +/- 3.8 | middle difference 0.3
PASS own MB mean difference at most 5
```

- One of main's readings was -197 ms, which is impossible. The check reset the stand-in before it removed the old worker, so the old worker's last request counted as the new one's first. Run 49955797378 also has negative readings.
- Without that one reading, the averages are about 168 ms apart. The middle results are 107 ms apart, against the order's "at most half a second later".
- The PM accepted this run's start time and memory on 2026-12-16 without a new run.
- The last run, 49965002527, removes each worker first and stops on an impossible reading. It is green: 22 ms between the middle results.

The PM had accepted memory from the average over 20 and 25 starts before seeing the last run's five-start figure of 12.5 MB. The exception above was decided after seeing it.

### Submission, worker and card tests, and every deliberate break

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49965002785, Node 22 on Linux.

```text
submission-to-worker.proof.ts: # tests 2 # pass 2 # fail 0 # skipped 0
pick-card-cases.ts and the card package's tests: # tests 154 # pass 154 # fail 0 # skipped 0
every old card, 27 pictures: PASS identical to main d07c620c0dd719889b55adf00368b391c0637a8d
one protection removed at a time, 30 in all. Each made at least one test fail:
PASS switch ignored: 2 test(s) fail
PASS the card step loads with cards off: 1 test(s) fail
PASS recovered posts edited: 1 test(s) fail
PASS a step error reaches the cycle: 1 test(s) fail
PASS late image failures not caught: 2 test(s) fail
PASS stop ignored: 1 test(s) fail
PASS no wait for a running drawing: 5 test(s) fail
PASS drawing limit missing: 1 test(s) fail
PASS drawing beside a running photo: 1 test(s) fail
PASS work starts after the time is up: 2 test(s) fail
PASS the edit changes the text: 1 test(s) fail
PASS contradicting selection accepted: 1 test(s) fail
PASS part-of-game props accepted: 1 test(s) fail
PASS saved market id not compared: 1 test(s) fail
PASS unknown game market accepted: 2 test(s) fail
PASS any team shown as picked: 2 test(s) fail
PASS unchecked source trusted: 2 test(s) fail
PASS photo of another player: 1 test(s) fail
PASS unverified photo used: 1 test(s) fail
PASS NBA stand-in accepted: 1 test(s) fail
PASS a refused edit is tried again: 1 test(s) fail
PASS earlier preview ignored: 1 test(s) fail
PASS preview images not compared: 1 test(s) fail
PASS text too long is cut, not refused: 1 test(s) fail
PASS the image library keeps a cache: 1 test(s) fail
PASS the card package keeps drawn cards: 1 test(s) fail
PASS the player row's own address is fetched: 1 test(s) fail
PASS cards load before the receipt is saved: 1 test(s) fail
PASS participantResolution dropped on the way: 2 test(s) fail
PASS participantResolution changed on the way: 2 test(s) fail
```

### Full static check

PR CI, on 0d23d1683ec6ff32cdcfc80184b251ba523e0b65: https://github.com/griff843/Unit-Talk-v2/actions/runs/49959756932

```text
$ pnpm verify
134 test summaries, every one with # fail 0
new test names in the log: 40 worker and preview tests, 55 named WORK-2026121553
```

The same PR CI run, in its two temporary-database jobs (fresh install, and upgrade from the production schema):

```text
PASS: all 37 gated baseline suites pass on the disposable database.
PASS: all 37 gated baseline suites pass on the disposable database.
```

### Independent review

The first review, of 5a6c54d4ccfede56405d35f8608e8b534ebf6c4a, required one fix: a bet on part of a game, such as `1i_spread`, could get a card that read as a full-game bet. The fix is in 9195e3a36b0c1dec2807e4b1430fee5674072607, with tests and three more breaks. The reviewer approved that commit with no required changes, and left the memory result open.

### The lane start

The preflight's full test run refused this start twice and passed on the third run. Nothing was skipped or changed between the runs.

```text
run 1, 19:10 ET: refused, PB2
run 2, 19:13 ET: refused, PB2
run 3, 19:16 ET: passed, all 41 checks
```

Both refusals were test 3 in `apps/ingestor/src/ingest-league-timeout.test.ts`, "a hung MLB league does not block NBA". On main's code, that file alone failed 4 of 10 runs on the same laptop. So the pass says nothing new about that test. The cause was found after the lane opened: the checkout held 2,000 saved test replies, and the collector checks each one. The same file, ten runs each:

| Folder | Whole test, ms | Failed |
|---|---|---|
| 2,000 files, as found | 186 to 203 | 1 of 10 |
| Emptied | 104 to 109 | 0 of 10 |

WORK-2026121571 has since fixed it on main.

## Verification

The commands and their output are above. **Not run locally:** `pnpm verify`, `pnpm test` and `pnpm test:db`. PR CI ran `pnpm verify` and the temporary-database suites on 0d23d1683ec6ff32cdcfc80184b251ba523e0b65.

## Runtime Verification

On 0d23d1683ec6ff32cdcfc80184b251ba523e0b65: the container run above, with stand-ins. Nothing was posted to Discord. Nothing was deployed, and no staging or production system was read or changed.

## Known limits

- The first real edit on Discord is not covered. It needs a private test channel and the owner's approval.
- A player's photo shows only if the API confirmed it when the pick was submitted. That check asks the league's own player list. NBA's did not answer a GitHub runner, so it may not answer our server either. The card then shows the name without a photo.
- The largest photo allowed, 2048 x 2048 and almost 2 MB, can run past its 1.5 seconds on the first card after a start. The card is then drawn without it.
- A prop's text post already shows a confirmed photo as a small picture, so with a card the same photo appears twice.
- A market name such as `player_1sthalf_points`, with no separator, would still read as a full-game prop. No such name was found in the code.

## Merge SHA Binding

Merge SHA: `0b9c4269db3f4355bf62ffc2edb29c4cf6f1abd9`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1958
