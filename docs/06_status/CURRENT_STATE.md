# Current State: Unit Talk V2

> **Last verified:** 2027-01-01, about 5:15 PM ET, from the production switches and tables (read only), the log of deploy
> run 53185423204, and `main` at `d941fa363`. The Discord server was read the same day with our bot, which sees 27 channels.
> Discord hides the rest from a bot without access, so those are known only from the 2026-09-19 audit.
>
> This is a dated page. A newer live reading wins. Whoever releases or switches something updates it.

## At a glance

| Question | Answer |
|---|---|
| Live release | `e532c9e8a`, since 2027-01-01, 3:20 PM ET. `main` is ahead of it |
| Merged, not live | Result marks on the pick itself, optional breakdowns under a pick, and the "Best Bet" label on 4 and 5 units |
| Official picks | **Live** since 2026-12-27, in NBA and NFL. 17 delivered |
| Track Only picks | Saved and graded, never posted. NHL, college football and UFC are Track Only |
| Results | **Live**: a one-line reply under the pick |
| Recaps | **Live**, in the recaps channel: daily 11 AM, weekly Monday 6 PM, monthly on the 1st at 8 PM, all ET |
| Odds collection | **On** for NBA, NFL, NHL, college football and UFC |
| Alerts on published picks | **No member has received one.** Player check: NBA, saved and not posted. Line and hedge alerts: deployed, off |
| Whole-market line, steam, hedge and injury alerts | Off. The old steam detector can't fire, because it counts price feeds instead of sportsbooks. A new one is in progress |
| Injury or lineup source | None connected |
| Game-day threads | **Not built.** Nothing opens a thread, and no application code reads the deployment's game-thread setting |
| Model or system picks | Off. No edge is claimed |
| Website | Static. Checkout is off and no public results are shown |
| Ready to launch? | **No claim is made.** See `docs/05_operations/LAUNCH_GATE_DEFINITION.md` |

## Where things post

| What | Where today | Where it belongs |
|---|---|---|
| Official pick and its result | The capper's own locked thread in `capper-corner` | The same. Trial, VIP and VIP+ |
| Recaps | `recaps` | The same. Everyone |
| Alert on a published pick | Nothing posts. The code would use the capper's thread | The alerts channel, not the capper's thread (Griff, 2027-01-01). Trial, VIP and VIP+ are promised these updates. **Open:** the exact channel's access and who is notified. Messages notify nobody in the code today |
| Steam | Nothing posts | Griff wants the steam channel used (2027-01-01). **Open:** the exact split. The membership contract puts whole-market steam in VIP+ |
| Free daily picks | Nothing posts, and no code sends there | Planned. Everyone |
| Best Bets | Switch closed. "Best Bet" on a 4 or 5 unit pick is only a label | A selected set, under its contract |
| `trader-insights` | Switch closed | Market intelligence for VIP+, not picks |

**"Live" here means that our system posts there.** It doesn't mean that members can see the channel. Access is set on the
server, so check it before telling anyone that members get something.

The server was partly rebuilt by 2026-10-15 toward `docs/03_product/DISCORD_SERVER_ARCHITECTURE_CONTRACT.md`. Names that
changed, with the same ids: `welcome` is now `start-here`, `vip-perks` is `membership`, `self-roles` is
`notification-preferences`, `legal-disclaimer` is `rules-responsible-play`, `vip-results` is `results`, `free-daily-picks`
is `free-picks`, `feedback-and-suggestions` is `suggestions`, and `cappers-space` is `capper-corner`. New channels:
`member-tools` (`1559933602987507842`), `help-center` (`1559933414281322586`) and `official-picks`
(`1559916949562200114`, empty). Our system posts only to threads in `capper-corner` and to `recaps`.

**Before sending to a new channel, give the bot access to it.** Since 2026-11-16 Discord leaves channels that a bot can't
view out of its channel list, so a channel missing from the list may still exist.

## The switches

| Switch | State |
|---|---|
| `official-picks` | Open since 2026-12-27 |
| `human-capper-recaps`, `recap-cards` | Open since 2026-12-28 |
| `pick-updates` | Closed. It has no row, and a missing row means closed |
| `best-bets`, `trader-insights`, `exclusive-insights` | Closed |

Only Griff opens one.

## Decided recently

- An alert says when a bet is no longer worth taking, never only that a price changed. Advice must be accurate, and an
  estimate says so. (2027-01-01)
- A breakdown is always optional. Never refuse or hold a pick for lacking one. (2027-01-01)
- A pick on a game that has started is allowed after a warning. (2026-12-31)
- Stakes are 1 to 5 units in half steps. (2026-12-16)
- The public record shows every settled official pick, losses included. Track Only is left out. (2026-12-31)

## Documents that are out of date

| Document | Read instead |
|---|---|
| `docs/mission/plan.md` section 2 and the "State" columns in section 4 | This page |
| `docs/mission/intent.md`, its description of the four pick targets | "The switches" above |
| `docs/05_operations/DISCORD_SERVER_MIGRATION_PLAN.md`, rows M30 to M33 | On hold. They conflict with the alerts decision |
| `docs/03_product/TRADER_INSIGHTS_CHANNEL_CONTRACT.md`, as a board for top picks | The Discord contract |
| `docs/03_product/PLATFORM_SURFACES_AUTHORITY.md` and `DISCORD_COMMAND_CATALOG.md` | This page and the code. Their "LIVE" labels are from March 2026 |
| `docs/discord/daily_cadence_spec.md` | `docs/05_operations/RECAP_CONTRACT.md` |
| Anything about lanes, tiers, proof bundles, `/dispatch` or `ops:lane-*` | `CLAUDE.md`, "Merging" |

Two contracts still disagree: the Discord contract gives priority support to every paying member, and section 4.4 of the
membership contract lists it under VIP+. Griff decides.

## Program states

Owner-ratified in `docs/00_constitution/CANONICAL_PROGRAM_STATE.md`, which decides them. This edition changes none.
