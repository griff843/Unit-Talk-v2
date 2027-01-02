# Recap Contract

**Status:** RATIFIED  
**Authority:** Runtime (`apps/api/src/recap-service.ts`)  
**Updated:** 2026-12-31 (player photos on recap cards, market names in words); 2026-12-17 (WORK-2026121592: ROI from unrounded units, recap cards); 2026-12-16 (founder decision on the monthly time); 2026-12-12 (WORK-2026121254: US Eastern schedule)

> **Owner decision, 2026-12-16** (GitHub issue #1747): daily at 11:00 AM, weekly on Monday at 6:00 PM, monthly on
> the 1st at 8:00 PM ET. **Owner decision, 2027-01-01:** the monthly moves to the first Monday of the month, same hour.
> Moving a post time never moves the reporting window: every window ends at 11:00 AM ET.

---

## 1. Timezone Authority

All recap triggers and window boundaries are evaluated in **US Eastern time** (`America/New_York`). DST is handled: Eastern is UTC-5 under EST and UTC-4 under EDT. This was set by WORK-2026121254 (owner intent, 2026-12-12) and replaces the earlier fixed-UTC schedule.

- **Trigger detection:** `detectDueRecapPeriods(now)` in `recap-scheduler.ts`. It reads the ET wall clock through `Intl` (`getEasternParts`).
- **Window boundaries:** `getRecapWindow(period, now)` in `recap-service.ts`. Every boundary falls at **11:00 ET** (`RECAP_WINDOW_BOUNDARY_HOUR_ET`). That is 16:00Z under EST and 15:00Z under EDT.
- **Labels:** ET calendar dates.

**Why 11:00 ET and not midnight:**
- The boundary matches the daily post time, so a daily recap covers exactly the settlements recorded since the previous daily post.
- A late game settled in the evening, say at 23:30 ET, lands in the next morning's daily recap. A UTC-midnight boundary (7 PM ET under EST) used to push evening settlements one day late.

---

## 2. Cadence and Trigger Schedule

The scheduler ticks every minute. Each period posts at its own slot, as its own recap. No period replaces another, and there is no `combined` recap.

| Recap | Posts at (ET) | Constant |
|-------|---------------|----------|
| `daily` | 11:00 every day, Mondays and the 1st included | `RECAP_DAILY_POST_HOUR_ET` |
| `weekly` | 18:00 every Monday | `RECAP_WEEKLY_POST_HOUR_ET` (confirmed by Griff 2026-12-16) |
| `monthly` | 20:00 on the first Monday of the month | `RECAP_MONTHLY_POST_HOUR_ET`, `isMonthlyPostDay` (confirmed by Griff 2026-12-16 and 2027-01-01) |

- A Monday has two posts: the daily at 11:00 and the weekly at 18:00.
- The first Monday of a month has three: the monthly posts at 20:00, after the daily and the weekly. The 1st has no monthly unless it is that Monday.
- Outside these minutes nothing fires.
- On a DST change day the slot is still the ET wall-clock hour. DST changes at 02:00 ET, never at a recap hour.

**Startup catch-up:**
- `checkForMissedRecaps` finds the latest ET slot at or before now for each period (`findLatestTriggerForPeriod`).
- It posts that window if it has not been posted yet.
- Only the latest window per period is caught up.

---

## 3. Window Definitions

Every window is `[startsAt, endsAt)` on settlement `created_at`, with both bounds at 11:00 ET. `getRecapWindow(period, now)` returns the window that closed most recently at or before `now`.

### Daily

- `startsAt`: the previous day at 11:00 ET
- `endsAt`: today at 11:00 ET
- Length: 24h. It is 23h on the spring-forward day and 25h on the fall-back day.
- Label: `Daily Recap - <Month Day>`, where the day is the ET date of `startsAt`.

### Weekly

- `startsAt`: the previous Monday at 11:00 ET
- `endsAt`: this Monday at 11:00 ET. The weekly posts at 18:00 the same Monday.
- The window is exactly the union of that week's seven daily windows: no gap, no overlap.
- Label: `Weekly Recap - <Mon Day>-<Sun Day>`

### Monthly

- `startsAt`: the 1st of the previous ET month at 11:00 ET
- `endsAt`: the 1st of this ET month at 11:00 ET. The monthly posts at 20:00 on the first Monday, up to six days later. Results from those days belong to the next monthly.
- The window is exactly the union of that month's daily windows.
- Label: `Monthly Recap - <Month Year>`

---

## 4. Settlement Inclusion Criteria

Each pick counts once, however many settlement records it has.

1. **Which recap:** the one whose window holds the pick's first result, by `created_at`. A pick already covered by an earlier recap of the same period is not added again.
2. **Which result:** the newest settled one when the recap is built. A correction is a new record that points at the one it replaces (`corrects_id`), so it takes over.
3. **Results that count:** `win`, `loss`, `push`, `void` and `cancelled`. A cancelled bet is shown as a void.
4. **Corrections are labelled:** `(corrected, was <old result>)`. The first result after a manual review, and a new row that keeps the same result, are not labelled.

So a result corrected after its daily was posted is not a new pick in the next daily. The weekly and monthly recaps that cover its first result show the corrected one, with the label. A recap already posted is not edited.

**What may post.** Recaps and single result notices follow the same switches:

- A pick waits on the switch of the channel it was delivered to. Official and authorized picks also wait on `human-capper-recaps`. A switch that is missing or can't be read counts as off.
- A pick in the official channel without a delivery authorization never posts, even with every switch on.
- An authorized pick held while a switch was off can still appear in a later weekly or monthly recap that covers it.

**No closing-line value.** A result notice never shows one, even when one is saved on the settlement record. It comes back only for closing prices marked as trusted (WORK-2026121554), and Griff decides when.

Recap eligibility guards (Track Only, member-visible audience, human-capper recap gate, stake required) are applied after this window filter; see `computeRecapSummary`.

Up to 5,000 most recent settlement records are scanned per recap computation (`RECENT_SETTLEMENT_LIMIT = 5_000`). If the window has 0 qualifying settlements, the recap is skipped (`ok: false, reason: 'no settled picks in window'`).

---

## 5. Top Play Selection

**Shown only for a win.** The recap has a Top Play field only when the row chosen below is a win. Otherwise the field is left out and nothing replaces it; every result is still listed under Settled Picks. A win with a known stake always ranks above a push or a loss, so this never hides one.

**Which row is chosen.** The settlement row with highest `profitLossUnits`, whatever its result. The recap's outbox row and audit entries are filed under this pick, shown or not. Tie-breaking:

1. Any other result before a void
2. Higher `profitLossUnits` first
3. Higher `stake_units` first (default 1u if null)
4. Later `created_at` first

---

## 6. Profit/Loss Unit Computation

| Result | Formula |
|--------|---------|
| `push` | 0 |
| `void` | 0. The stake is also left out of the units risked, so a void doesn't change ROI |
| `loss` | −stake |
| `win` (positive odds) | stake × (odds / 100) |
| `win` (negative odds) | stake × (100 / |odds|) |
| `win` (null/invalid odds) | stake (1:1 fallback) |

Stake defaults to 1u when `stake_units` is null or non-finite.

A parlay is one pick: one result, one stake, one line in the recap, never a line for each leg. A leg that
pushes or is void drops out, and the units are worked out from the price of the legs left, which the
settlement saves as `settledOdds`. When every leg drops out the parlay is a push.

**ROI** is net units divided by units risked, times 100, worked out from the unrounded sums and rounded once
to two decimals (WORK-2026121592). Rounding the units first can move the figure: for the five picks of
December 16, 2026 it gave −64.06% where the unrounded figure is −64.09%. Net units and units risked are
still shown rounded to two decimals.

---

## 7. Embed Required Fields

Every recap embed (Discord rich embed) must include all of the following:

| Field | Content |
|-------|---------|
| `title` | `<Period> Recap - <date range>` |
| `color` | `0x2f855a` (green) if `netUnits ≥ 0`; `0xc53030` (red) otherwise |
| `Record` (inline) | `W-L-P` format, followed by the number of voids when there are any: `3-1-0 (1 void)` |
| `Net Units` (inline) | `+X.XXu` format with sign |
| `ROI` (inline) | `+X.XX%` format with sign |
| `Sample` (inline) | `N picks over D days` |
| `Top Play` (full width) | Selection (market), Result, P/L, Capper. Only when the top play is a win (§5) |

The market is always in words, such as `player prop` or `game total`, never the saved internal name.

**Small sample warning:** If `totalPicks < 20`, the Sample field appends: `_Small sample — interpret with caution_`

---

## 8. Idempotency

Recap posts are deduplicated by idempotency key:

```
recap:<period>:<channel>:<windowEndsAt>
```

If an outbox row already exists with `status = 'sent'` for this key, the recap service returns `ok: true, postsCount: 0` without re-posting.

If a row exists in `pending` or `processing`, it is reused rather than creating a duplicate.

### Scheduler dedup (`system_runs`)

- **What is recorded.** Each scheduled post records a `system_runs` row: `run_type = 'recap.post'`, `details {period, windowEndsAt, windowStartsAt, outcome}`. `outcome` is `posted`, `no_settled_picks` or `skipped_delivery_stop`; the last also records `excludedByDeliveryStop`, the number of picks left out.
- **Where the decision is made.** Before posting, the tick and the startup catch-up both call `resolveRecapPostPlan` in `recap-scheduler.ts`.
- **Delivery stop.** A window that comes due while the stop is on is recorded as finished. Releasing the stop later never publishes that window. Each period decides separately: a pick left out of a daily can still appear in the weekly or monthly, if the stop is off when that recap comes due. The scheduler logs `picks_excluded_by_delivery_stop` so that it does not read as a quiet day.
- **Steady state.** A window is skipped when a succeeded run with the same `period` and `windowEndsAt` exists.

**UTC-to-ET transition (WORK-2026121254).**
- **The problem.** Under the UTC schedule, windows ended at UTC midnight. Those keys never equal an ET key, because 11:00 ET is 15:00Z or 16:00Z. Exact-key dedup alone would therefore re-post settlements a UTC-era recap had already published.
- **The rule.** Let L be the latest recorded `windowEndsAt` for the period, and [S, E) the nominal ET window.

  | Case | Action |
  |---|---|
  | L ≥ E | Skip: already covered. |
  | S < L < E | Skip. This only happens across the cutover, and it prevents double counting. The remainder [L, E) is carried by the next window, unless the delivery stop applies (see below). |
  | L < S, L is a UTC-midnight key, and S − L ≤ one window length | Post [L, E) instead of [S, E), so the UTC-era tail is not dropped. This is a one-time bridged window, and its label names the extra day. |
  | Otherwise | Post the nominal window. |
- **Delivery stop at the changeover.** If S < L < E and the stop holds back any settled pick in [L, E) when the window comes due, [L, E) is recorded as `skipped_delivery_stop` and the next window starts at E. Every pick in [L, E) is dropped, including any the stop does not cover. The scheduler logs `changeover_window_dropped` with the window and the number of picks, without pick contents.
- **Outbox evidence.** The scheduler posts first and writes `system_runs` afterwards, so a crash in between leaves a published recap with no run row. A UTC-era outbox row for the window's start or end date therefore also counts towards L, unless it is a known failure (`dead_letter`, or `pending` with a recorded error).
- **When it stops.** Once one ET window is recorded for a period, L equals S and the transition cases cannot fire again.

---

## 9. Delivery Channel

Default channel: `discord:recaps` (channel ID `1300411261854547968`).

**Temporary exception, this week's test only.** Griff approved a private channel for the recap test on
2026-12-16 (02:07Z). It doesn't change the members' destination. Scheduled recaps for members stay off until
WORK-2026121526 is live in production; after that, the members' recap channel is the destination.

Channel may be overridden via `options.channel` (manual trigger) or `UNIT_TALK_DISCORD_TARGET_MAP` env variable for named target resolution.

Receipt type recorded: `discord.message`  
Audit action: `distribution.sent`, actor: `recap-service`

---

## 10. Dry-Run Mode

`RECAP_DRY_RUN=true` causes `postRecapSummary` to return `ok: true, postsCount: 0, dryRun: true` without posting to Discord or writing an outbox row. Used in development and CI.

---

## 11. Dev vs Prod Routing

| Environment | Behavior |
|-------------|----------|
| Dev (no `DISCORD_BOT_TOKEN`) | Returns `ok: false, reason: 'DISCORD_BOT_TOKEN not configured'` |
| Dev (`RECAP_DRY_RUN=true`) | Skips post, returns summary, no outbox row |
| Prod | Posts to `discord:recaps`, writes outbox + receipt + audit |

No separate dev channel routing is implemented in the runtime. Dev isolation is achieved entirely via `RECAP_DRY_RUN`.

---

## 12. Recap Cards

WORK-2026121592. Picture cards posted in place of a recap's text, in one post that is never edited (#2151).
The daily keeps the look Griff approved on 2026-12-16. The weekly and the monthly each have a look of their own
(Griff, 2027-01-01).

**Switch.** A row named `recap-cards` in the live switch table (`delivery_kill_switch`), read through
`isKilled`. Cards run only when that row exists and says not killed. A missing row, a failed read or no
switch repository all mean text only, so cards are off until the row is released. The name is a constant
in `recap-service.ts`. It is changed through `POST /api/discord/kill-switch` like `human-capper-recaps`,
which records who changed it and needs a reason to release it. Turning it on is Griff's decision, and
needs the production API's highest memory, plus the cards' extra from the WORK-2026121592 container
check, to stay within 80% of 512 MB.

**What is added.**

| Recap | Cards |
|-------|-------|
| Daily, one capper | One card: name, record, units, ROI and each pick |
| Daily, several cappers | A summary with one row per capper, best units first, then one card per capper in that order |
| Weekly | One card, the climb: each capper's units through the week, as a line |
| Monthly | One card, the gold poster: the record beside the month's best play, with units and ROI below |

Cappers are grouped by `picks.capper_id` and named by `cappers.display_name`. A card holds 10 picks;
a capper with more gets further cards ("Picks 11-14 of 14"). Every figure comes from the same picks
and results as the text.

**Weekly and monthly.** Both hold up to 12 cappers with 50 or more picks each.

- **The climb** moves a line at each pick's first settled result, by what the pick's newest result is worth. One
  capper gets a dot per pick, and the best play is named on the graph at its own dot. With several, the five with the best units have a
  color and a number, the others are thin gray lines, and all are listed below in order of units.
- **The gold poster** lists one capper's three best plays, or every capper in order of units.
  Beside the record stands the month's best play, melting into the gold (Griff, 2027-01-02): the player with the team's
  logo faint behind, or for a team bet or a missing photo the team's logo. A game total shows both logos, and a month
  without a win the Unit Talk mark. With several cappers a line names the play.
  A green triangle points up at units won, a red one down at units lost (Griff, 2027-01-02).
  They move: the card posts as an animated WebP whose first frame is the whole still picture. When the motion fails,
  takes over 15 seconds or is over 800 KB, the still picture posts instead. A still over 800 KB loses its player photo.
- **Voids and corrections** don't send these two back to text, since a busy period nearly always has one. A void is in
  no record, units or ROI. A corrected pick counts once, with its newest result. A note on the card gives both counts.
- **Best plays** are wins in the Top Play order (§5), with the player's photo or the team's logo. When one of them
  can't be read with certainty, the card leaves the whole section out.

**Player photos** (asked for by Griff, 2026-12-31; the look approved on 2026-12-16 had team logos only).

- **On a row:** a player prop shows the player's photo with the team's logo beside it. A team bet shows the logo.
- **Behind the figures:** the highest winning play of the card, in the Top Play order (§5). A capper card uses that
  capper's best win, and a daily summary the best win of the whole recap. A prop shows the player, a team bet the team's
  logo. A game total, or a card without a win, keeps the Unit Talk mark. It is decoration, so the alt text doesn't name it.
- **The standard** is the live pick card (Griff, 2026-12-31): recaps keep its look, with only small changes. So the best
  win is at full brightness on its team's color, and the figures have a soft shadow to stay readable over it.
- **A capper's only pick** is drawn by the pick card itself, so the two can't drift apart. The date replaces the market,
  the odds and stake move above the footer, and the footer shows the result and units in the result's color. A win has
  the player, or the team's logo, large over the team's color. A loss or push has the Unit Talk mark, with the player
  or logo small. The record and ROI are in the alt text only.
- **Which photo:** only the address the API confirmed for exactly that player when the pick was submitted, by the pick
  card's rule. A pick saved before its player had a photo uses the one on file now, confirmed the same way (2027-01-01).
  Those checks share 5 seconds for the whole recap, apart from the photo limits below. Past that, the team logo is shown.
  Only approved hosts are read.
- **A photo never costs a card.** One that is unconfirmed, missing or over 1.5 seconds, or past 12 seconds for the whole
  recap, gives the team logo. A card that can't be used with photos, or is over 800 KB, is drawn again without them.

**Order, all or nothing.**

1. Before anything posts, the switch and both stops (`official-picks`, `human-capper-recaps`) are read, then every
   settlement row of every pick in the recap.
2. The cards are drawn one at a time, within 45 seconds. In one API process, card steps run one after another.
3. The switch and stops are read again. The recap is worked out again too, and a changed one drops the cards.
4. One message holds every image and no text. Without cards, the text posts as it did before cards existed.

**Text only** when any of these holds, logged with a fixed word and no names or pick contents:

- for a daily, a pick in the recap has a settlement row with `corrects_id`, more than one row, or a newest row that
  isn't a win, loss or push. All rows count, whenever saved, also after the window closed
- for a daily, a void or cancelled pick in the window, unless members never see that pick (Track Only)
- for a weekly or monthly, only voids are left, or a pick's newest result is no longer the one in the recap
- a pick without a saved stake, odds or capper, or a capper without a saved name, or two cappers with
  the same shown name
- the 5,000 settlement read limit was reached
- for a daily card, a pick whose bet, line or teams can't be read with certainty by the pick card's rules
  (parlays among them)
- more than 12 cappers on a summary, or more than 10 images
- a name or bet that doesn't fit, or an image over 800 KB
- the switch is off or unreadable, or a stop is on
- more than 45 seconds for the wait for a turn, the reads and the drawing together
- image work of an earlier recap is still running

**Fonts.** The API image sets `FONTCONFIG_FILE` to the card package's `fonts.conf` before the process
starts, as the worker image does.

---

## 13. What This Contract Does Not Cover

- Manual recap triggers via API (`POST /api/recap/:period`) — covered in route-level docs
- Recap content policy (what qualifies a pick for inclusion beyond settlement status) — governed by settlement-service
- Retroactive recap correction — settlement records are immutable; section 4 says which recaps show a correction. A recap already posted is not edited
