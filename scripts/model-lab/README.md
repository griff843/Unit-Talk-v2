# Model lab

Offline tests of betting models against closing prices. Research only: it writes to no database, scores no live
pick and posts nothing. Every verdict it prints is `UNPROVEN`; certification stays with
`docs/05_operations/MODEL_EDGE_ACCEPTANCE_STANDARD.md`.

```bash
tsx scripts/model-lab/cli.ts observations.jsonl results.jsonl
SGO_API_KEY=... tsx scripts/model-lab/probe-cli.ts --confirm   # at most 3 SGO requests, counts only
SGO_API_KEY=... tsx scripts/model-lab/history-cli.ts download <private folder> 2026-01-01 2026-12-24 --confirm
tsx scripts/model-lab/history-cli.ts summary <private folder> 2026-01-01 2026-12-24   # counts only
```

Input rows are described in `types.ts`. Keep the files out of git: they hold provider data that has to be deleted
if the SGO subscription ends. The downloader refuses a folder inside a repository or without `sgo` in its name.

The probe ran on 2026-12-25, one NBA game per window. November 2026 had closing prices and lines by book on 788 of
824 player sides. November 2024 and November 2025 had none, which fits SGO's statement that these began in January
2026. Older games do carry results.

## Rules the code enforces

- A model sees prices up to the decision time and results of games finished before it. It never sees the closing
  price or the result. A row with a later price stops the run.
- The model is compared with the no-vig closing price on the same rows. Ranges resample whole games.
- A close on another line counts as missing.
- A market is left out when one book sits far from the others on the same line. Older stored prices can carry
  another source's line (#1936), and that looks like a large edge.

## First run, 2026-12-25

71 MLB games, June 23 to 29, 2026, decision two hours before the start. Hits, RBI and total bases; strikeouts had
too few two-sided books. `player-rate` used results from April 18.

| Model | Market | Predictions | Gain over the close (log loss, 95% range) |
|---|---|---|---|
| Player history | Hits | 954 | -0.004 (-0.018 to +0.009) |
| Player history | RBI | 702 | -0.003 (-0.014 to +0.008) |
| Player history | Total bases | 553 | -0.010 (-0.032 to +0.010) |
| Price plus player history | Hits | 539 | +0.004 (-0.008 to +0.016) |
| Price plus player history | RBI | 390 | +0.003 (-0.007 to +0.012) |
| Price plus player history | Total bases | 205 | +0.003 (-0.006 to +0.012) |

Zero is inside every range, so no model here has shown it beats the close. Seven days is far too little to tell.

- Taking one book's price when it beat the others by 3% or more gave 108 bets at +4.5% closing value. Returns were
  inconclusive. This is worth testing on clean prices, not a finding.
- Without the wrong-line check, the same rule on total bases showed +48% return over 395 bets. That is the storage
  fault, not an edge. The check may also miss smaller faults.
- Overs came in less often than priced (hits 52% against 57%). Bench players who entered late may explain some of
  it. Lineups are not stored, so this is not a betting signal.

## NBA player props

```bash
tsx scripts/model-lab/nba-cli.ts extract <private folder> 2026-01-01 2026-12-24
tsx scripts/model-lab/nba-cli.ts test <private folder> 2026-02-01 2026-06-30 close   # or: open
```

`nba-projection` multiplies expected minutes, rate per minute and what the opponent allows, from finished games only.
`market-plus-nba` starts at the sportsbooks' price and moves only as far as earlier results justify.

The test was set before any result was seen:

- **Development:** February 1 to June 30, 2026. The model may be changed here. January is history to learn from, and
  only about half of its props have a closing price.
- **Final test:** October 1 to December 24, 2026. Run once, after the model is fixed. The start date of the final test
  comes more than 90 days after the last development game.
- **Main measure:** set for version 1 as the gain over the closing price for `market-plus-nba` at `close`. Version 2 has
  its own measures, below, written down before the final test.
- `open` compares with the opening price. Books open at different, unrecorded times, so the best opening price across
  books was not necessarily on offer at one moment. Bets in that mode are not evidence of a return.
- Pick'em apps and exchanges are left out of the price.

Bets on other lines used to be dropped when the result landed exactly on the main line, `market-plus-nba` used its
main-line projection for bets on other lines, and it kept learning past the cut-off. After those three corrections the
development games of all three leagues were measured again on 2026-12-25. No conclusion changed. No main line was hit
exactly in these periods, every run learned daily, and `v2` in the NHL and NFL was identical. `market-plus-nba` moved
slightly: NHL +6.4% over 463 bets (it was +6.5% over 464), NFL +4.6% over 1,404 (it was +4.2% over 1,408).

### Version 1, development games

580 games, February 1 to June 13, 2026, at the closing price. Gain is log loss, with a 95% range.

| Market | Projection alone | Price plus projection |
|---|---|---|
| Points | -0.044 (-0.051 to -0.036) | 0.000 (-0.001 to +0.001) |
| Rebounds | -0.031 (-0.038 to -0.023) | +0.000 (-0.000 to +0.001) |
| Assists | -0.034 (-0.043 to -0.026) | -0.000 (-0.001 to +0.001) |
| Threes | -0.018 (-0.024 to -0.012) | +0.001 (-0.000 to +0.002) |

The projection alone is clearly worse than the sportsbooks. Added to the price, it doesn't beat them.

Taking one book's closing price when it beat the average by 3% or more gave 1,837 bets. They looked worth about +5% and
returned about 0%. So distance from the plain average of books is not value by itself.

### Version 2

Set after seeing version 1 and a comparison of 22 books on the development games. No single sportsbook was clearly
better than the average of the others. Two exchanges were, slightly.

- One fair price from every sportsbook, including those on another line. A book more than 5 points from the middle is
  set aside, where version 1 dropped the whole market.
- Learned from earlier settled props in all four markets together: each market's lean to the over, how far to move
  toward the exchanges, and how far toward our projection.
- Bets may be at any sportsbook's line, priced without that book's own price.

Development games at the closing price gave version 2 a gain of +0.0005 (+0.0001 to +0.0008) and +4.3% (+1.9% to +6.5%)
over 8,644 bets. Do not read that as an edge:

- 93% of the bets were unders. Our projection added nothing that shows.
- A model with no opinion, which only takes a book that differs from the rest, returned more (+7.2%).
- The best closing price among 15 books may not have been on offer to anyone at one moment.

### Why version 2 did not go to the final test

Betting every under returned -3.3% at the middle price and +1.3% at the best one, and `v2-lean-only` returned the same as
`v2`. So version 2 is a lean toward unders at the best of many prices. The final test can be used once, and it is kept for
a version that does better than that. Its result has not been looked at.

Props where the player got under 60% of their usual minutes went under 86% of the time, against 51% priced. They are 4% of
props and hold most of the lean.

### Version 3

`v3` predicts the chance of such a short game from finished games and the schedule (`nba-minutes.ts`) and learns how far that
should move the price. It leaves the stat projection out. Reports now also show the return at the middle price on the main
line, which does not depend on catching the best of many books.

Version 3 did not earn the final test either. The predicted risk was real (1.5% short games in the lowest fifth, 9.9% in
the highest), but the over rate did not fall with it, so the under lean does not come from games we can see coming. At the
middle price it found 15 bets in 579 games. Every positive return so far needs the best of many books' closing prices.

### Opening prices, set before any result was seen

```bash
tsx scripts/model-lab/nba-cli.ts openers <private folder> 2026-02-01 2026-06-30        # games known: 30 hours before
tsx scripts/model-lab/nba-cli.ts openers <private folder> 2026-02-01 2026-06-30 54     # the same with an older cut-off
```

Closing prices are the hardest to beat, so this asks an easier question: can our projection tell which way one book's
opening price will move, and does betting it early pay? `nba-openers.ts` learns from the move to the other books' closing
price, which says far more per prop than one win or loss.

- The model sees one book's own opener and games that started at least 30 hours earlier. It never sees another book's
  opener, because opening times are not recorded.
- It bets at that same opener when the expected return is 3% to 15%. More than 15% is treated as an error the book would void.
- A prop counts as one stake, however many books qualified.
- **Measure:** the `projection` row, all markets, at 30 hours. The return and the closing value must both have a 95% range
  above zero on the development games, and the closing value must stay above zero at 54 hours. `lean` is the control: it knows
  each market's usual drift and nothing about players.
- Passing earns one run on the final test with the same measure. It would still not show that the opener could be bet for a
  useful amount. Only the live recorder can show how long an opener stays up.

**Result, development games: it did not earn the final test.** 582 games, about 329,000 opening prices.

- The predicted move had a 0.20 correlation with the real one, against 0.05 for the control. The signal is real and small.
- 436 bets on 165 props returned +13.8% (-5.4% to +36.2%), so zero is inside the range. The control placed no bets.
- Closing value was +16.6%, but it came from openers at BetRivers, BetParx and SugarHouse that sat 50% or more away from the
  close. Those look like bad prices. At the larger books closing value was about zero.
- At 54 hours: +12.3% (-11.4% to +40.9%), with the same pattern.

After this run, a bet worth more than 25% at the other books' close counts as cancelled by the book and is left out.
For the NBA that removes 21 bets: the return falls to +5.5% (-14.1% to +28.0%) and closing value to +1.2% (-1.3% to +3.8%).
The rule only ever removes gains, so it leans low. The first figures lean high.

### Final test, not run

A version goes to the final test only if, on development games at `close`, its gain over the closing price and its return at
the middle price both have a 95% range above zero. The same two measures then decide the final test, with learning stopped
at June 30. Everything else in that output is description, not a result to pick from.

## NHL and NFL

```bash
SGO_API_KEY=... tsx scripts/model-lab/history-cli.ts download <folder named sgo-nhl-...> 2026-01-01 2026-12-24 NHL 250 --confirm
SGO_API_KEY=... tsx scripts/model-lab/history-cli.ts download <folder named sgo-nfl-...> 2026-01-01 2026-12-24 NFL 100 --confirm
tsx scripts/model-lab/nba-cli.ts extract|test|openers <folder> ...   # the same commands as the NBA, the league is read from the folder
```

The owner approved the downloads on 2026-12-25. The last number is the most requests a run may send. In one week of each,
98% of NHL and 99% of NFL prop sides had a closing price by book. `leagues.ts` holds what differs by league.

Set before any result was seen:

| | NHL | NFL |
|---|---|---|
| Develop on | February 1 to June 30, 2026 | September 20 to November 30, 2026 |
| Final test, once | September 29 to December 24, 2026 | December 1, 2026 to the Super Bowl, February 14, 2027 |
| Props | Shots on goal, goalie saves, points, assists, blocks | Receptions, receiving, rushing and passing yards |

- **At the close:** `v2`, all props. Its gain over the closing price and its return at the middle price must both have a 95%
  range above zero.
- **At the open:** `projection`, all props. Its return and closing value must both have a 95% range above zero.
- That is four chances to pass by luck, so a single narrow pass is checked again on the other measure before it earns the
  final test. The final test's own games stay out of reach: the commands refuse dates from `sealedFrom` on.
- The NFL feed has no playing time, so a projection is per game. About 150 development games and no gap before the final
  test make it an early reading, not proof. A starting goalie is not always known when saves open.

### Results on development games

Neither league earned its final test. Ranges are 95%.

| | NHL, 520 games | NFL, 161 games |
|---|---|---|
| `v2` gain over the close | +0.0003 (-0.0000 to +0.0007) | +0.0013 (-0.0001 to +0.0027) |
| `v2` return at the middle price | 2 bets | +2.2% (-8.2% to +12.3%), 286 bets |
| `v2` return at the best price | +8.1% (-2.8% to +19.1%), 392 bets | +5.0% (-0.0% to +9.9%), 1,117 bets |
| Projection alone, gain over the close | -0.0098 (-0.0126 to -0.0070) | -0.0453 (-0.0566 to -0.0333) |
| Opening prices | No bets, move correlation 0.20 | 4 bets, move correlation 0.15 |

- Overs were overpriced in both leagues: every over at the middle price lost 11.0% in the NHL and 9.7% in the NFL. Every
  under still lost about 3%, so the lean does not pay for the margin.
- NFL rushing unders returned +6.9% (+1.0% to +12.8%) at the best price with no model. That is one split of many over ten
  weeks, chosen after seeing it, so it is something to watch and not a finding.
- The NFL projection starts each player from nothing in September. Results from earlier seasons would help it most.

## Live prices

```bash
tsx scripts/model-lab/live-cli.ts record <private folder> <last day> NBA,NHL,NFL,NCAAF,NCAAB --confirm
tsx scripts/model-lab/live-cli.ts archive <private folder> --confirm
tsx scripts/model-lab/live-cli.ts summary <private folder> NBA,NHL
```

Past data has one opening and one closing price per book, at moments that can differ. It cannot show whether an outlying
price could really be bet. The recorder looks at every market and book in a league at once, once a minute, before the
start, and saves changes only. That allows two questions to be tested: how long an outlying price lasts, and whether some
books follow others late enough to act on. Prices during play are not recorded.

`archive` moves finished six-hour files to the private bucket as Parquet, under `raw/sgo-live/<league>/<year>/<day>/`, and
deletes a local file only after reading the archived copy back. The local folder has the same rules as the history: private,
outside git, "sgo" in its name.

### On the server

The owner approved two weeks of recording on the Hetzner server on 2026-12-25. The recorder is built into one file that needs
only Node, and runs from the Node image the app already uses, in a container of its own:

```bash
esbuild scripts/model-lab/live-cli.ts --bundle --platform=node --format=esm --outfile=recorder.mjs \
  '--external:./live-archive.js' '--external:../warehouse/*'
docker run -d --name sgo-recorder --init --restart no --cpus 1 --memory 2g --cap-drop ALL --read-only --user <owner> \
  --log-opt max-size=5m -e SGO_API_KEY -v <folder>/recorder.mjs:/app/recorder.mjs:ro -v <folder>/sgo-live:/data/sgo-live \
  <node image> node --max-old-space-size=1536 /app/recorder.mjs record /data/sgo-live 2027-01-08 NBA,NHL,NFL,NCAAF,NCAAB --confirm
docker stop sgo-recorder   # stops it
```

`--restart no` matters: a refused key must not be asked again. `archive` is not approved for the server. It needs the bucket's
writer key, which is meant to live only in the `warehouse-archive` GitHub environment, and `raw/sgo-live` is not in the
archive's manifests or deletion inventory yet.
