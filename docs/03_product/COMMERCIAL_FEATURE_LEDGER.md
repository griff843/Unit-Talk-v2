# Commercial Feature Ledger

| Field | Value |
| --- | --- |
| Owner | Griff (product decisions); the workstream named on each row (evidence) |
| Status | Active. Evidence read on 2026-12-16 from `main` at `7e18cef6f` |
| Purpose | What each promised capability has behind it today, and how it compares with direct competitors |
| Entitlements | [`MEMBERSHIP_PRODUCT_CONTRACT.md`](MEMBERSHIP_PRODUCT_CONTRACT.md), whose section 9 item 5 requires this ledger |
| Roadmap | [`docs/mission/plan.md`](../mission/plan.md). This file holds evidence and gaps, never a second backlog |

This ledger grants nothing. It approves no deploy, delivery, provider, spending, price or public claim.

## 1. How to read it

**State is the highest level with evidence:**

| State | Evidence needed |
| --- | --- |
| Not built | A code search that found nothing usable |
| Built | Code exists, and no automated test was found for it |
| Tested | An automated test exercises it. This records that the test exists, not that it passed today |
| Deployed | The code is in the live release **and** its service runs there. It may still be switched off |
| Accepted | A written record that Griff accepted it |
| Unknown | Not established. Never read as "absent" |

Rules:

- Code on `main` is not deployed. The live release is `f93394e1e` (promoted 2026-12-16 by deploy run
  49841615876, which failed afterwards; see `docs/06_status/CURRENT_STATE.md`).
- "Deployed" is not "available to members". Only the membership contract's activation states, backed by
  live evidence, decide what may be advertised.
- Production was not read for this edition. Facts about it come from existing records.
- Update a row in the PR that changes it, with the new evidence. Re-measure before relying on an old row.

**Priority:** `Launch` is needed for the first commercial launch. `Later` is wanted, but not needed for
launch. `Future` has no schedule.

**Workstreams:** `Alerts`, `Game day`, `Commerce and cappers`, `Data capacity`, `Research`, `Release`.
[`docs/mission/plan.md`](../mission/plan.md) section 3 says who holds each one.

## 2. Feature inventory

### 2.1 Picks, delivery and results

| Capability | Tier | State | Evidence | Gap | Priority | Workstream |
| --- | --- | --- | --- | --- | --- | --- |
| Official pick posted to the capper's Discord thread, with a receipt | Trial, VIP, VIP+ | **Accepted** for two picks in one private channel, 2026-12-12 | `apps/worker/src/runner.ts`, `delivery-adapters.ts`; `official-picks-exactly-once.test.ts`; issue #1747 comments 7654600935 and 7655677716 | Not acceptance of the full lifecycle. The switch is off again, and one capper is on the delivery list | Launch | Release |
| Pick submission on a phone | Cappers | Deployed | `apps/smart-form/e2e/phase-one.spec.ts`, `multi-leg-slip.spec.ts` | Two props could not be entered on 2026-12-12 because the players were missing from the catalog | Launch | Release |
| Capper sign-in with an allow-list | Cappers | Deployed | `apps/smart-form/auth.ts`, `lib/auth-allowlist.ts`, `test/allowlist.test.ts` | Each added capper needs Griff | Launch | Release |
| Unit size, 1 to 5 in half steps | Cappers | Deployed as 0.5 to 5 in half steps | `apps/smart-form/lib/form-schema.ts`, `apps/api/src/smart-form-validation.ts` | Decided by Griff, 2026-12-16. To fix in code: the form and server minimum must be 1, not 0.5, and Discord `/pick` accepts 0.01 to 1,000 | Launch | Commerce and cappers |
| AI-assisted analysis checked by the capper | Trial, VIP, VIP+ | Not built | No analysis field in the form | Field, draft step, capper confirmation and a record of both | Launch | Commerce and cappers |
| Automated grading | All | Deployed, **old version: don't rely on it** until PR #1945 is deployed. Nothing new to grade while odds collection is off | `apps/api/src/grading-service.ts`, `grading-service.test.ts` | #1945 makes a finished game settle the right pick for every bet type. It is merged, not in the live release. Then needs live results | Launch | Release |
| Manual settlement and corrections | Operators | Deployed. Two real settlements recorded 2026-12-13 | `apps/api/src/settlement-service.ts`, `settlement-service.test.ts` | A corrected result isn't labelled as corrected for members | Launch | Release |
| Result notice for each settled pick | Trial, VIP, VIP+ | Deployed. Two posted 2026-12-13 | `grading-service.ts`, `human-capper-recap-gate.ts`; issue #1747 comment 7666398930 | Switched off | Launch | Release |
| Pick update, correction or withdrawal after posting | Trial, VIP, VIP+ | Not built | No code edits or follows up a sent pick | Part of section 2.2 | Launch | Alerts |
| Live (in-game) official picks | Trial, VIP, VIP+ | Not built as a pick type | The form badges started games, `BetForm.tsx`. No live label, score or clock is stored, and no start-time check was found on submission | A live label and rule before any live pick is delivered | Later. Check at launch that no unlabelled live pick can go out | Release |
| Selected free picks | Free | Not built | No Free destination exists in code | Free label and its own destination | Launch | Game day |
| Complete public settled record | All | Discord `/results` deployed. Website not built | `settlements-query.ts`; `apps/web` pages are static | Settled records on the website, with losses and corrections | Launch | Game day |
| Daily, weekly and monthly recaps | All | Deployed with US Eastern times since 2026-12-16. Result of the first live test: not recorded here | `recap-scheduler.ts`, `recap-service.ts`, `recap-service.test.ts`; PR #1935 | The monthly time in code is 11 AM; the decision is 8 PM ET. Voids aren't counted | Launch | Alerts |
| Discord `/recap` | All | Deployed but **broken** | `apps/discord-bot/src/commands/recap.ts:120` calls `/api/operator/capper-recap`. No route in `apps/api` serves it | Add the route or change the call | Launch | Alerts |
| Pick, result and recap graphics | All | Tested, and **not connected** to delivery | `packages/presentation-cards`, `cards.test.ts`; PRs #1929, #1932 | Connect them. Text must still post if a card fails | Launch | Game day |
| Player or team picture on a pick | All | Deployed | `pick-asset-resolver.ts`, `pick-asset-resolver.test.ts`; PR #1848 | None known | Launch | Game day |

### 2.2 Pick-aware intelligence

This is the product's main commercial difference. Today **no running process connects an alert to a
published pick**.

| Capability | Tier | State | Evidence | Gap | Priority | Workstream |
| --- | --- | --- | --- | --- | --- | --- |
| Update on a published pick: line move | Trial, VIP, VIP+ | Not built | `packages/alert-runtime/src/alert-agent-service.ts` never refers to a pick. Its alerts hold event, market and player ids | Match to delivered picks, say whether the move helps or hurts, send once | Launch | Alerts |
| Update on a published pick: injury or status | Trial, VIP, VIP+ | Not built. Parts are tested | `packages/alert-runtime/src/injury-notification-pass.ts:50` filters to players on open picks, but nothing calls it. Its source, `injury-placeholder-source.ts:8`, returns an empty list | A live source and something that runs it. Which leagues our provider covers is unknown. **Open launch blocker:** a league launches only when its source is proven, and at least one is needed | Launch | Alerts |
| Update on a published pick: lineup | Trial, VIP, VIP+ | Not built | No collector, table or alert | Source unknown. **Open launch blocker**, same rule | Launch | Alerts |
| Hedge on a published pick | Trial, VIP, VIP+ | Not built for picks | Whole-market detector only, below | Link to a pick, and validation before any member sees one | Launch, if validated | Alerts |
| General line-movement alerts | Free gets general ones; VIP+ customizes | Tested. A scheduled GitHub job looks for moves. Since PR #1949 (2026-12-16) it saves and posts nothing unless `UNIT_TALK_LINE_ALERTS_LIVE` is `true`, and that isn't set | `packages/alert-runtime/src/alert-agent-service.ts`; `.github/workflows/ingestor-staleness-alert.yml` | Scheduled every 5 minutes, but the last 60 runs were about 10 hours apart on average. NBA, NHL and MLB only. Reads at most 10,000 rows, less than one full NBA save. Compares with the oldest price inside the hour, so a move can look small | Later | Alerts |
| Hedge, middle and arbitrage detection | VIP+ | Tested, not running | `packages/domain/src/hedge-detection.ts`, `hedge-detection-service.test.ts` | Looks back 15 minutes and compares providers, so one provider can't produce a match | Later | Alerts |
| Steam moves | VIP+ | Tested, same job as line movement, also switched off | `alert-agent-service.ts` | Same limits | Later | Alerts |
| Customizable alerts and filters | VIP+ | Not built | The builder in Command Center saves in the browser and sends nothing | Preferences, entitlement check, delivery | Later | Alerts |
| Email, SMS or other external alerts | VIP+ | Not built | Code search | Everything | Future | Alerts |

### 2.3 Community and game day

| Capability | Tier | State | Evidence | Gap | Priority | Workstream |
| --- | --- | --- | --- | --- | --- | --- |
| Game-day threads, basic version | Trial, VIP, VIP+ | **Built in the previous platform, not yet in v2.** Nothing there starts a thread today. Port and adapt, don't rebuild | Section 2.7. In v2, `delivery-adapters.ts` can post to a thread that already exists, and its target is blocked. Two thread tables exist and no code uses them | What to reuse and what to change is in section 2.7. Acceptance: [Discord contract](DISCORD_SERVER_ARCHITECTURE_CONTRACT.md) section 5 | Launch | Game day |
| Community chat and moderation | By area | Unknown | Discord settings, not code | Check with real member accounts | Launch | Commerce and cappers |
| Capper discussion and Q&A | Trial, VIP, VIP+ | Unknown | Discord settings | Same check | Launch | Commerce and cappers |
| Capper-hosted live sessions | VIP+ | Not built | No code or schedule | Hosts, format, frequency, access check | Later | Game day |
| Original programming: podcast or show, live sessions, highlights | Decided: VIP gets early podcast access and live-event areas; VIP+ gets capper-hosted sessions. Highlights are used for growth. Whether full episodes are public: not decided | Not built | No show, recording or schedule in code. RAS announced a public live YouTube show (section 3.2) | First step: one format, one host, one schedule we can keep | Later. Not a launch requirement | Game day |
| Dedicated lounge | VIP+ | Not built as its own area | The server design has Strategy Lab | Decide whether Strategy Lab is the lounge | Later | Game day |
| Contests and giveaways | VIP, and more at VIP+ | Not built | Code search | The applicable rules must be checked first | Later | Commerce and cappers |
| Education | All; full library from Trial up | Not built in code. Discord content unknown | Website copy only | Owner and first lessons | Later. Basic help is Launch | Game day |

### 2.4 Membership and commerce

Requirements: [`WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md`](WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md).
All rows belong to `Commerce and cappers`, and all are `Launch`.

| Capability | State | Evidence | Gap |
| --- | --- | --- | --- |
| Whop products, prices and roles | Set up, read in Whop on 2026-12-16 | Trial $1 once, ending after seven days; VIP $49.99 and VIP+ $99.99 a month. VIP and VIP+ each give one role and are set to remove it at the end. **Whop owns** checkout, billing, renewal, cancellation, trial end, and adding and removing the Discord role | Trial shares VIP's product and role, and needs its own |
| Checkout link on the website | Deployed, off by default | `apps/web/src/lib/site-config.ts`, `site-config.test.ts`; PR #1772 | Turn on only after the purchase path is proved |
| $1 seven-day trial with no renewal | Set up in Whop as a one-time purchase. Griff reports that Codex has already tested Whop extensively (2026-12-16; results not located) | Whop's job. No Whop code exists here, and none is needed | Match to those results: a trial gets its role, loses it after seven days and isn't charged again. Test only what has no result |
| Role changes copied to our records | Deployed | `member-tier-sync-handler.ts`, `discord-bot-foundation.test.ts` | None for access: our commands read the Discord role, not this copy |
| Our own trial clock and hourly expiry job | Deployed, **candidate to retire** | `apps/api/src/trial-expiry-service.ts`; `computeTrialEffectiveUntil` in `apps/api/src/routes/member-tiers.ts:107`; the `trial-expiry` job in `apps/api/src/index.ts:61` | It repeats Whop's job. Retire it in its own change, after trial end, early VIP and role removal are matched to results, so that two systems never manage one membership |
| Access checks on Discord commands | Deployed | `apps/discord-bot/src/role-guard.ts` | Channel access needs a check with real accounts |
| Upgrade, cancellation, refund, failed payment | Partly read: a role is set to be removed when access ends | Whop's job | Match the rest to Codex's results. Build nothing |
| Referrals | Unknown in Whop; no code here | Code search | Use Whop's own if it is enough |
| Member support | Unknown | The Discord migration plan names an outside ticket tool | A named person and a fallback contact |
| Website tier list | Deployed, out of date | `site-config.ts` lists injury, line and hedge alerts under VIP+ only | Match the membership contract |
| Terms: renewal, refund, privacy | Built as drafts | `apps/web/src/app/terms/page.tsx` says they are pending | Write in the refund rule Griff decided on 2026-12-16, then review |

### 2.5 Cappers

| Capability | State | Evidence | Gap | Priority | Workstream |
| --- | --- | --- | --- | --- | --- |
| Capper record, ROI and leaderboard in Discord | Deployed | `member-performance-service.ts` and its test; PR #1759 | Counts only picks proved delivered. `/stats` matches by display name, issue #1761 | Launch | Game day |
| Closing line value on records | Deployed, empty. **Old version: don't rely on it** until PR #1948 is deployed | #1948 stores true closing prices. It is merged, not in the live release. Then needs odds collection | No claim until there is real evidence | Launch, for new picks | Release |
| Public capper profiles | Not built | `apps/web/src/app/cappers/page.tsx` says they are unavailable | A profile with the full settled record | Launch | Game day |
| Track Only, test, official, free and model-shadow records kept apart | Deployed for Track Only, test and official | `member-performance-service.ts`; `performance-cohort.test.ts` | Free picks need their own label once they exist | Launch | Release |
| Recruitment, probation and compensation records | Not built | Only a welcome post exists | Requirements: [capper onboarding contract](../05_operations/T1_CAPPER_ONBOARDING_CONTRACT.md) section 8. No payout automation | Later | Commerce and cappers |

### 2.6 Owner-only research, models and data

These serve Griff, not members. None is a promise to customers.

| Capability | State | Evidence | Gap | Priority | Workstream |
| --- | --- | --- | --- | --- | --- |
| Command Center operations pages | Deployed, real data | [Readiness measurement](../05_operations/READINESS_MEASUREMENT_2026-09-14.md), corrected 2026-09-18: deployed and used by operators. `/picks`, `/review`, `/settlement`, `/exceptions`, `/performance`, `/operations/discord` | None known | Launch | Release |
| Line movement, book comparison, opening and closing lines | Deployed, stale or empty while odds are off | `/research/lines`, `/research/props`, `/intel/line-movement` | The board reads only the newest 5,000 rows | Later | Research |
| Player and team game logs, trends, splits | Not built | No per-game stat table | Planned, after finished-game results are saved | Later | Research |
| Matchups, injury page, watchlists, shortlist, notes, daily briefing, assistant | Not built | `/intel/injuries` is a fixed empty list | Everything | Later | Research |
| Send a candidate to Smart Form | Not built | Pick Builder submits directly instead, which the Command Center contract retires | Prefill Smart Form | Later | Research |
| Model scoring of candidates | Deployed, off | `candidate-scoring-service.ts`, `scheduler-policy.ts` | Fix or replace it before relying on it | Later | Research |
| Human approval of model picks | Deployed | `distribution-service.ts`, `review-pick-controller.ts` and its test | None known | Before any model pick | Research |
| Odds collection within a fixed budget | Tested. Merged 2026-12-15 and 2026-12-16, not deployed | PRs #1940, #1948 | Remaining steps are in `docs/mission/plan.md` | Launch | Release |
| Archive of old odds data | Deployed as a daily GitHub job. The newest run on 2026-12-16 succeeded | `.github/workflows/warehouse-archive-conveyor.yml`, `conveyor.test.ts`; [`WAREHOUSE_ARCHIVE_CONTRACT.md`](../05_operations/WAREHOUSE_ARCHIVE_CONTRACT.md) | Completeness and restore are not proved yet (WORK-2026121547) | Launch | Data capacity |
| Capacity for six leagues | Unknown | No measurement on live data | Measure one league first | Launch, for the leagues offered | Data capacity |

### 2.7 What the previous platform already has

Griff said on 2026-12-16 that Game Day Live was already built. **PM decision from that:** port and adapt the older
platform's code instead of rebuilding it.

Read on 2026-12-16 in `griff843/unit-talk-production` at `fb153d31b`. This is a code reading:
nothing was run. **Whether any of it ever ran for members is unknown.** Its own documents claim much more than
the code shows. The repository is [reference only](../05_operations/legacy_repo_reference_boundary.md).

| Capability | What the code has | What stops it from being used as it is | Decision |
| --- | --- | --- | --- |
| Game-day threads | `threadService.ts` and `automatedThreadService.ts` (`apps/discord-bot/src/services`): one thread per game, a check for an existing one, a pinned opening message, buttons, posts for picks, live updates and results, archiving, records in `game_threads`. `liveSportsChecker.js`: an older version that opens a thread 15 minutes before the game | Nothing in the current bot starts a thread: the calls in `eventHandler.ts` are commented out, and `SmartFormBridge.ts` has a placeholder where the thread should be created. After a restart, the check for an existing thread fails, so duplicates are possible | **Port and adapt** |
| Pick alerts | `AlertAgent` sends an alert with AI-written advice for each pending pick. `vipNotificationService.ts` sends new picks by direct message | Both announce a pick. Nothing found watches a published pick for line, injury or lineup changes | Reuse ideas only |
| Line, steam, hedge and injury alerts | Detector files for lines and hedges, and message layouts for injuries and others | That repository's own audit of 2026-03-06 lists the scheduled detectors as "RUNTIME BROKEN". No injury source was found | Don't port. v2 has its own line and hedge detectors |
| Recaps | Daily, weekly and monthly recaps with capper breakdowns, on a schedule that is off by default | v2 already has tested recaps | Don't port |
| Graphics | Scripts that try out player pictures side by side. No pick, result or recap cards were found | v2 already has tested cards | Don't port |

**Reuse for threads:** the order of steps (check, post, open the thread, pin, save), the opening message and
buttons, the result post, and closing after the game.

**Change for threads:**

- Use v2's events, picks and delivery, with one saved thread per event that survives restarts and retries.
- Give Trial, VIP and VIP+ the same access. The old text and buttons keep some updates for VIP+.
- Drop the Odds API and MySQL, which the older version needs.
- Close after the last pick on the game is settled. The older version also locks the chat for three hours when
  the game starts, which is the opposite of what Griff wants.
- **Never port placeholder content.** Parts of the old code fill posts with random numbers and placeholder names
  instead of real data.

## 3. Competitive capability matrix

### 3.1 Who we compare with

Unit Talk competes for memberships with **human-led picks communities, handicapping groups and commercial
syndicate-style services**. Props.Cash and Outlier are benchmarks for our internal research and indirect
substitutes. They are not the main comparison.

How this was gathered, on 2026-12-16:

- Public pages only. Nobody signed up, bought, or joined a server.
- **Advertised** is the seller's own statement. It has not been verified.
- **Observed** was visible on a public page.
- **Unknown** means not found. It never means that the competitor lacks it. Most of these products live
  inside private servers that we did not enter.
- Pages were read as text, so images and video were not assessed. Check prices again before using them.

| Competitor | Public pages read | Identity |
| --- | --- | --- |
| GoldBoys | [goldboys.com](https://goldboys.com/), [Whop](https://whop.com/goldboys/goldboys/) | Confirmed |
| House of Stimms | [Whop](https://whop.com/house-of-stimms/) | Confirmed |
| ToTheMoon | [DubClub](https://dubclub.win/ToTheMoon/) | **Probable**, not confirmed |
| GameScript | [gamescript.ai](https://gamescript.ai/), [App Store](https://apps.apple.com/us/app/gamescript/id6756134775), [articles](https://sports.gamescript.ai/), [capper 1](https://sports.gamescript.ai/dan-gamble.html), [capper 2](https://sports.gamescript.ai/parlay-chef.html) | Confirmed. An app first, with a community |
| Right Angle Sports (RAS) | [raspicks.com](https://raspicks.com/), [archive](https://raspicks.com/archive), [terms](https://raspicks.com/terms), [newsletter](https://raspicks.substack.com/archive), [show](https://raspicks.substack.com/p/ras-college-football-show-week-0), [App Store](https://apps.apple.com/us/app/ras-picks/id6818250815) | Confirmed. A release service with an app |
| Pick City | [Whop](https://whop.com/pickcity), [Discord listing](https://discord.com/servers/pick-city-1054238990460534834) | Confirmed |
| Cook The Books | [cookthebooksvip.com](https://cookthebooksvip.com/), [Whop](https://whop.com/cook-the-books) | Confirmed |
| ParlayScience | [parlayscience.com](https://parlayscience.com/), [Whop](https://whop.com/parlayscience) | Confirmed |
| Official Picks | [Whop](https://whop.com/officialpicks) | Confirmed. Added as a large Whop community |
| PromoGuy | [Whop](https://whop.com/promoguy), [2023 sheet](https://docs.google.com/spreadsheets/d/1GroTno0bDRouPmnPYWMCrsUE54je-zezoSlyYaxqbTk/edit) | Confirmed. Adjacent: promotions and value bets |

### 3.2 Matrix

**Decision:** `Match` the useful standard, `Exceed` it, use an `Alternative`, or `Defer`. The measures are
proposed for PM review. They are product measures, not new gates.

| Capability | Competitors advertise | Observed on public pages | Value to a member | Our state | Decision | Priority | Workstream | Measure |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Updates on a pick after it is posted | RAS warns **before** a release. GoldBoys and GameScript alert when a pick is posted. Updates afterwards: unknown for all | Unknown | Learns when something important changes | Not built | Exceed | Launch | Alerts | Section 4 |
| Injury and line-movement alerts | Unknown for all ten. Outlier, a research tool, advertises injury reports and line movement | Unknown | Saves watching the market | Not built for picks | Exceed, for published picks | Launch | Alerts | Section 4 |
| Interactive game-day threads | Cook The Books: members follow bets live together. GameScript: a game center. Threads by game: unknown for all | Unknown | Shares the game with cappers and members | Built in the previous platform, not yet in v2 | Exceed | Launch, basic version | Game day | [Discord contract](DISCORD_SERVER_ARCHITECTURE_CONTRACT.md) section 5 |
| Public results that include losses | Cook The Books says every bet is tracked. Pick City and House of Stimms stress transparency | RAS: a searchable archive with losses, units, closing line and CLV. PromoGuy: a 2023 sheet that names the group. Its Whop page doesn't link to it. Others: wins or totals only, or unknown | Can check the record before paying | Discord only | Match RAS | Launch | Game day | Every settled official pick is public, losses and corrections included, and totals equal our records |
| Closing line value | RAS | RAS, per play | Shows whether the price was good | Built, no data | Match RAS | Launch, for new picks | Release | Shown only with a stored closing price; otherwise "unavailable" |
| Independent verification of results | RAS names an outside tracker | Not confirmed: the tracker page showed no data | Trust | Not built | Defer | Later | Game day | Decide once there is a public record to verify |
| Capper profiles | GoldBoys, GameScript, RAS, Cook The Books and ParlayScience describe a team | GameScript: articles on two cappers. ParlayScience: seven names, no records | Chooses whom to follow | Not built for members | Exceed, with full records | Launch | Game day | Each active capper has a profile that matches the settled data |
| Leaderboards | GoldBoys groups "hot cappers". Others unknown | Unknown | Compares cappers fairly | Deployed in Discord | Match | Launch | Game day | Shows sample size and dates; losses included |
| Written analysis | GameScript with every pick. ParlayScience, Cook The Books, Pick City and Official Picks in general; ToTheMoon on its top tier | RAS newsletter. Some Cook The Books buyers mention reasons with picks | Understands the pick | Not built | Match | Launch | Commerce and cappers | Every official pick has a reason its capper approved |
| Live picks | Cook The Books, Official Picks | Unknown | Bets during games | Not built | Defer | Later | Release | Live label, time and price stored before any is sent |
| Community and access to cappers | All but RAS describe a community | Member counts only | Belonging, and answers from cappers | Unknown until live Discord is checked | Match | Launch | Commerce and cappers | Real member accounts see the right areas, and questions reach the capper |
| Original programming: podcast or show, live sessions | RAS announced a public live YouTube show | Announcement only | Hears cappers think aloud | Not built | Exceed | Later | Game day | The agreed schedule is kept |
| Education | GameScript articles, RAS guide, Cook The Books library | The RAS guide and GameScript index are public. Cook The Books' "University" is marked as coming soon | Bets more sensibly | Not built | Match the basics | Later | Game day | A short public starter guide |
| Graphics | Cook The Books cheat sheets | Win images at GoldBoys and ToTheMoon | Easy to read and share | Tested, not connected | Exceed, with losses shown too | Launch | Game day | Every supported pick, result and recap renders; text still posts if a card fails |
| Recaps | GameScript: a weekly email with its results. Cook The Books posts its record in Discord. RAS grades plays automatically in its app | RAS record updates that include losses | Sees results without searching | Deployed with US Eastern times | Exceed | Launch | Alerts | Each recap posts once, at its time, with totals that match our records |
| Trial and price | GameScript: $1, shown as 3 days on its site and 7 in the App Store. GoldBoys' terms say no trial | GoldBoys $60 a month, House of Stimms $49.99, GameScript $100, ParlayScience $30 for two weeks. RAS sells by season | Low-risk start | $1 for seven days, set up in Whop, not proved in our records | Match, with no automatic renewal | Launch | Commerce and cappers | [Whop contract](WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md) section 7 |
| Refund terms | RAS: the undelivered part is refundable at any time. GoldBoys, GameScript and ToTheMoon's platform: mostly non-refundable | Public terms for those four; unknown for the rest | Knows the risk | Decided 2026-12-16, not yet published | Match RAS for clarity | Launch | Commerce and cappers | Plain terms shown before payment |
| Support | Contact route at all ten | Links visible, not used | Problems get fixed | Unknown | Match | Launch | Commerce and cappers | A test request is answered by a named person |
| Referrals | Cook The Books runs an affiliate program. Others unknown | Outside review pages use affiliate links for several groups | Rewarded for sharing | Unknown in Whop | Match, through Whop | Launch | Commerce and cappers | One referral followed from link to payment |
| Personal tracking and filters | RAS app records a user's own bets. GameScript filters by sport and capper. GoldBoys alerts by capper | Store descriptions only | Sees their own results | Not built | Match | Later, VIP+ | Commerce and cappers | Uses the member's own saved bets |
| Models and data tools | GoldBoys, GameScript and Cook The Books for members; RAS uses models internally | Descriptions only | Better picks | Internal only | Alternative: we do the research for the member and keep the tools private | Later | Research | No model claim without the existing acceptance standard |
| Sports covered | GameScript lists twelve. RAS lists three | Same | Follows their sports | Depends on data | Alternative: fewer, stated honestly | Launch | Data capacity | Each advertised league has live data, grading and alerts |

### 3.3 What this does and doesn't show

- We found no public page from these ten that advertises updates to a pick after it is posted, or organized
  threads for each game. That is a reason to build them. It is **not** proof that nobody has them.
- RAS sets the standard for public results. We should meet it before comparing ourselves with it.
- Don't claim to be first, only or best. More features or more picks is not more value.
- Learn from how products work. Never copy their text, graphics or other material.
- Gaps found here go into `docs/mission/plan.md`. Not every competitor feature is needed before launch.

## 4. Pick-aware updates: proposed acceptance

For PM review. These follow the founder direction of 2026-12-16 and change no formal threshold.

1. **Relevant.** Every update names one published, unsettled official pick, linked through a verified
   event, participant and market. An opponent or lineup change counts only when it materially affects that
   pick.
2. **Honest.** It shows the original line and price, the current ones, the source and the time observed. It
   invents no effect and no cause. It speaks about **the pick we published** and never assumes that the
   member placed the bet.
3. **Fresh.** If the source is late or missing, nothing is sent and an operator can see why.
4. **Once.** The same change to the same pick produces one update, across restarts and retries.
5. **Quiet when it should be.** No updates for settled, void or Track Only picks, or for changes below the
   set size.
6. **On time.** Measure from when our system first saves the change to the Discord post. Proposed: 95%
   within two minutes. Report the provider's own delay separately, and set the promise to members from the
   measured total.
7. **Measured by usefulness.** Review a weekly sample for accuracy, relevance, duplicates and delay. The
   number of alerts is never a goal.
8. **For everyone who can see the pick.** Trial, VIP and VIP+ get the same material facts at the same time.

Before line alerts go live: compare with the price in force 60 minutes earlier, cover every saved price
whatever the volume, and prove with a test that a move is caught at its full size.
