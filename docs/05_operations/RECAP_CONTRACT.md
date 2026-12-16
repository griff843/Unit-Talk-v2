# Recap Contract

**Status:** RATIFIED  
**Authority:** Runtime (`apps/api/src/recap-service.ts`)  
**Updated:** 2026-12-16 (founder decision on the monthly time); 2026-12-12 (WORK-2026121254: US Eastern schedule)

> **Decision not yet in code, 2026-12-16.** Griff moved the **monthly** recap to **8:00 PM ET** on the 1st
> (GitHub issue #1747). The code on `main` still posts it at 11:00 AM. The tables below describe the code. The
> change is listed in `docs/mission/plan.md`. The reporting window doesn't move: it still ends at 11:00 AM ET on
> the 1st. Daily (11:00 AM) and weekly (Monday 6:00 PM) are confirmed.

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
| `monthly` | 11:00 on the 1st of the month. **Decided: 20:00**, not yet in code | `RECAP_MONTHLY_POST_HOUR_ET` |

- A Monday has two posts: the daily at 11:00 and the weekly at 18:00.
- The 1st of a month has the daily and the monthly at 11:00, posted separately.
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
- `endsAt`: the 1st of this ET month at 11:00 ET
- The window is exactly the union of that month's daily windows.
- Label: `Monthly Recap - <Month Year>`

---

## 4. Settlement Inclusion Criteria

A settlement record is included in a recap window if and only if:

1. `status = 'settled'`
2. `result IN ('win', 'loss', 'push')` — voids and other statuses are excluded
3. `created_at >= startsAt AND created_at < endsAt`

Recap eligibility guards (Track Only, member-visible audience, human-capper recap gate, stake required) are applied after this window filter; see `computeRecapSummary`.

Up to 5,000 most recent settlement records are scanned per recap computation (`RECENT_SETTLEMENT_LIMIT = 5_000`). If the window has 0 qualifying settlements, the recap is skipped (`ok: false, reason: 'no settled picks in window'`).

---

## 5. Top Play Selection

Top play = the settlement row with highest `profitLossUnits`. Tie-breaking:

1. Higher `profitLossUnits` first
2. Higher `stake_units` first (default 1u if null)
3. Later `created_at` first

---

## 6. Profit/Loss Unit Computation

| Result | Formula |
|--------|---------|
| `push` | 0 |
| `loss` | −stake |
| `win` (positive odds) | stake × (odds / 100) |
| `win` (negative odds) | stake × (100 / |odds|) |
| `win` (null/invalid odds) | stake (1:1 fallback) |

Stake defaults to 1u when `stake_units` is null or non-finite.

---

## 7. Embed Required Fields

Every recap embed (Discord rich embed) must include all of the following:

| Field | Content |
|-------|---------|
| `title` | `<Period> Recap - <date range>` |
| `color` | `0x2f855a` (green) if `netUnits ≥ 0`; `0xc53030` (red) otherwise |
| `Record` (inline) | `W-L-P` format |
| `Net Units` (inline) | `+X.XXu` format with sign |
| `ROI` (inline) | `+X.XX%` format with sign |
| `Sample` (inline) | `N picks over D days` |
| `Top Play` (full width) | Selection (market), Result, P/L, Capper |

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

## 12. What This Contract Does Not Cover

- Manual recap triggers via API (`POST /api/recap/:period`) — covered in route-level docs
- Recap content policy (what qualifies a pick for inclusion beyond settlement status) — governed by settlement-service
- Retroactive recap correction — settlement records are immutable; corrections use `corrects_id` chain and produce new settlement records which will appear in future windows
