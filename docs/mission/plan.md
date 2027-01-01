# Mission Plan — live

**Owner:** Claude. Rebuilt 2026-12-16 from the founder decisions on issue #1747 and from current evidence. Direction updated 2026-12-30; the rest is as read on 2026-12-16. This is the only roadmap. It is not a log or a ticket list.
**Read against:** `origin/main` `75c14313e` (2026-12-16), GitHub pull requests and workflow runs, and existing records. Production was not read for this edition.
**Archives, read on demand, never at session start:**
[`plan-readings.md`](plan-readings.md) (dated readings to 2026-11-04) ·
[`plan-lessons.md`](plan-lessons.md) (operating lessons) ·
[the October–November edition of this plan](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/mission/plan.md) (Git history) ·
[`plan-history-2026-09.md`](plan-history-2026-09.md)

Every dated figure is a reading taken at one moment. Re-measure before relying on it. Mark what you can't
verify **UNKNOWN**. Live evidence overrides this page.

---

## 0. Direction (Griff, 2026-12-30)

The full text is in [`intent.md`](intent.md), "Founder direction — 2026-12-30". It governs where this page differs.

1. **Goal:** launch and grow a commercially successful sports intelligence platform, starting with a human-led picks
   service enhanced by automated intelligence. No fixed date.
2. **Published picks are watched through their whole life:** live odds, line movement, injuries, availability, results,
   automated grading, corrections and closing-line value.
3. **What members get:** transparent performance records, professional graphics, recaps, personalized tracking, premium
   alerts, membership management, onboarding and essential support. The PM added basic game-day threads on 2026-12-16.
4. **At the same time, not afterwards:** research, predictive models, analytics and sports intelligence. The human-led
   service is how we launch, not the limit of the product. Full model certification still isn't needed for the
   human-led launch (section 7, row 1).
5. **Track Only is for validation.** Real picks are judged by enough representative volume, accurate settlement and
   truthful reconciliation, not by a calendar. A labelled manual fallback is valid and claims no provider
   verification and no CLV. Provider evidence is never made up.
6. **Ready to launch** means shown to work for customers, reliable to operate and authorized for production.
7. **Unchanged:** every number in the readiness contract, every requirement for system picks and edge claims, and
   every reserved decision. Human picks have their own launch gate.

---

## 1. Standing holds

In force until Griff changes them:

- `best-bets`, `trader-insights` and `exclusive-insights` stay kill-switched. Griff opened `official-picks` on
  2026-12-27, for picks to each capper's own thread, and the recaps on 2026-12-28.
- Track Only never creates delivery. `human-capper` containment cannot deliver on its own (§8).
- Do not requeue or alter pick `706b136b`.
- No provider unparking, containment change or member delivery. No clearing of the stranded canary
  `processing` rows. No re-enabling of cron job 5.
- Until WORK-2026121526 is live, nobody runs a results backfill.

---

## 2. Where we are

> **Out of date.** This table and the "State" columns in section 4 describe 2026-12-16. Today's state is in
> [`CURRENT_STATE.md`](../06_status/CURRENT_STATE.md).

| Question | Reading, 2026-12-16 |
|---|---|
| Live release | `f93394e1e`, promoted 2026-12-16 by deploy run 49841615876. That run then ended **failed** at a late settings check, because the switched-off ingestor keeps restarting (caused by #1920). Nothing was rolled back |
| Health | Status run 49881659874, 2026-12-16 2:13 PM ET: API, worker and Discord bot healthy with 0 restarts; ingestor restarting. Fix: WORK-2026121551, required before the next deploy |
| Containment | `human-capper`; odds collection off |
| Real deliveries | Two real picks reached the correct private channel on 2026-12-12 and were settled on 2026-12-13. Griff accepted the delivery. This is not acceptance of the full lifecycle |
| Recaps | US Eastern times (PR #1935) are live. A Griff-approved test window in the private channel may be open until the Thursday 2026-12-17 11 AM ET recap is checked. The weekly recap of 2026-12-14 was not posted; that week was let go on 2026-12-15 |
| Safe odds collection | Merged: PRs #1940, #1943, #1945, #1946, #1948, #1949. Not deployed. Line-alert posting is off since #1949 merged. The two new migrations (#1946) are on staging, and nothing remains to apply there. Not applied to production, which waits for Griff |
| Every other capability | [Commercial Feature Ledger](../03_product/COMMERCIAL_FEATURE_LEDGER.md) |

---

## 3. Who owns what

One owner per area. An owner brings gaps here, not to a second list. Session names are today's
assignments and can change; the area stays.

| Workstream | Holds | Owner, 2026-12-16 |
|---|---|---|
| Alerts | Updates on published picks (line, injury, lineup, hedge); recaps; alert runtime | `recap-windows` |
| Game day | Game-day threads; pick, result and recap graphics; website records and capper profiles | `ut-presentation` |
| Commerce and cappers | Whop setup: products, $1 trial, roles, refund settings and referrals; access checks with real accounts; support; capper program; Smart Form rules | `ut-capper-acceptance` |
| Data capacity | Storage, archive, capacity for six leagues | `ut-db-remediation` |
| Research | Player history, the owner's research page, the prop model | `ut-presentation`, alongside game-day threads (Griff, 2026-12-30) |
| Release | Deploy path, WORK-2026121520, WORK-2026121526, WORK-2026121527 with 1528, merge queue | `ut-harness-trim` |
| Priorities, verdicts, questions for Griff | This plan | PM |
| Anything reserved | [`intent.md`](intent.md) "Reserved decisions" | **Griff** |

**Discord Waves 0–6: no activity found since October 18, open work reassigned.** The November plan gave it to
an independent Codex worker. On 2026-12-16 GitHub showed no open Discord pull request or lane under it. Its
open work goes to these owners, after checking each item against current code:

| Leftover | Owner |
|---|---|
| Wave 1 access checks with real Free, Trial, VIP, VIP+ and Capper accounts; issue #1751. Issue #1752 repairs our own trial records: recommended to close, because Whop does this | Commerce and cappers |
| Retired onboarding buttons, issue #1750; slow performance reads, issue #1823 | Commerce and cappers |
| `/stats` identity, issue #1761 | Game day |
| Server layout, issue #1756 | Game day proposes. **Griff approves any change to the live server** |

---

## 4. Order of work

Areas run in parallel where they don't touch the same files. `docs/governance/CONCURRENCY_CONFIG.json` sets
the limits, not this page.

### Step 1 — safe data and correct results (now)

| Work | State | Owner |
|---|---|---|
| Deploy mode that only collects data, with line alerts off (WORK-2026121520) | Merged 2026-12-16 (#1949). Off until Griff approves the two deploys that start it | Release |
| A full slate can't crash the collector; far-off games are saved less often (WORK-2026121527, with 1528) | Built, not merged | Release |
| Nothing posts with its switch off, and no result is lost (WORK-2026121526) | Built, waits for the two above and for Griff | Release |
| A switched-off service stays up, and the deploy check survives one restart (WORK-2026121551) | Order drafted. **Required before the next deploy** | Release |
| Acceptance of the whole SGO path on staging, with fixtures only and zero delivery (WORK-2026121531) | Order prepared. Progress is in its lane record. Not proved until its staging test passes on `main`. **#1949 and the two deploys don't replace it.** Goals are below | Release |
| Recap test in the private channel, for this week's test only | Under way. The window may be open until the Thursday 2026-12-17 11 AM ET recap is checked | Alerts |
| Save a price only when it changes (WORK-2026121542) | Draft. Must be live before NHL and NFL start | Data capacity |
| Prove the odds archive is complete and can be restored (WORK-2026121547) | Order written | Data capacity |
| Two players could not be picked on 2026-12-12 because the catalog didn't have them | Find why, then add what's missing | Release |
| A corrected result is labelled as corrected for members | Not started | Release |

**What WORK-2026121531 must prove,** with no call to SGO:

- Opening and closing prices are saved with their own source, and a stale or unproven close never counts as trusted.
- CLV is worked out from the saved close, and closing-price recovery can run twice safely.
- The right game and team settle each pick, and an unmatched result is held.
- The storage limit and the stop both end a run before it writes more.
- Nothing is delivered and no alert leaves the test.
- The staging proof passes on `main`, on the merge commit.

Then, with Griff's approval at each step: start NBA, measure the first day, decide on the next league.

### Step 2 — the commercial gaps (start now where no live data is needed)

| Work | First step | Owner |
|---|---|---|
| Updates on published picks, including a correction or withdrawal | Link saved changes to delivered picks and prove it with fixtures. Injury status needs WORK-2026121543; the lineup source is unknown | Alerts |
| Game-day threads, basic version | Port and adapt the previous platform's thread code ([ledger](../03_product/COMMERCIAL_FEATURE_LEDGER.md) section 2.7) to meet the [acceptance list](../03_product/DISCORD_SERVER_ARCHITECTURE_CONTRACT.md). Don't rebuild it | Game day |
| Graphics on picks, results and recaps | Connect the tested cards, with text as the fallback | Game day |
| Selected free picks | A free label and its own destination. Nothing is sent while delivery is off | Game day |
| Basic help for new members | One short public starter guide | Game day |
| Whop setup | Products, prices and role removal were read on 2026-12-16 ([Whop contract](../03_product/WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md) section 2). After the existing test results are found: give Trial its own product and role | Commerce and cappers |
| Match Whop's acceptance points to the tests already run | Griff reports that Codex has already tested Whop extensively (2026-12-16; results not located). Find them, then match trial end, buying VIP early and role removal. Don't repeat a test. Test only a point that has no result | Commerce and cappers |
| Retire our own trial clock and hourly expiry job | Only after those points are matched. A small change of its own | Commerce and cappers |
| Customer terms, support contact and referrals | Publish the refund and trial rules where people buy. Name who answers support. Follow one referral from link to payment | Commerce and cappers |
| Community and capper Q&A areas | Check them with real member accounts | Commerce and cappers |
| Broken `/recap` command | Add the missing route or change the call | Alerts |
| Monthly recap at 8 PM; voids counted in every recap | Change 11 AM to 8 PM, and count voids, with tests | Alerts |
| Website records and capper profiles | Settled records with losses and corrections | Game day |
| Website tier list | Match the membership contract | Commerce and cappers |
| Analysis checked by the capper; 1 to 5 units in half steps everywhere | Design the first. The unit rule is decided and can be built | Commerce and cappers |

### Step 3 — launch check

Every promised feature is proved with real member accounts, on the release that will serve them. Griff then
decides on member delivery. Check too that no unlabelled live pick can go out.

### Alongside the steps above

Griff, 2026-12-30: research, models and analytics continue at the same time as the launch work, and don't hold it up.

- Player stats and the NBA research page (WORK-2026121543, 1544, 1545), the prop model, and the rest of the owner
  research list in the [Command Center contract](../03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md).
- Personalized tracking and premium alerts for members. Both are now named parts of the member experience. Which of
  them the first launch needs isn't decided here; the launch gate and the tiers in the membership contract stand.

### Later

Black Label has no schedule.

Original programming (a podcast or show, live sessions and highlights), owner Game day. First step: choose one
format, one host and one schedule we can keep.

---

## 5. What must be true before odds collection starts

Carried forward from the October list and updated. A parked or stale reading isn't a defect by itself.

| Area | State |
|---|---|
| Usage limit with a hard stop | Merged (#1940) |
| True closing prices, and an alert from the server when odds stop | Merged (#1948). Not deployed. The GitHub check runs only about every 10 hours |
| A finished game settles the right pick, for every bet type | Merged (#1945) |
| Right line, price and team on each offer | Merged (#1943) |
| Database size check and future partitions | Merged (#1946). Both are in the staging catalog (#1897 comment 7777995908). The approval and apply record are in private working notes and aren't published, so they can't be checked from GitHub. No new staging apply is needed. **Not applied to production, which needs Griff** |
| Data-only deploy mode | Merged (#1949). Not deployed |
| The whole path proved on staging with fixtures | **Not proved yet:** WORK-2026121531, in Step 1 |
| Full-slate memory and storage | WORK-2026121527 with 1528 |
| NCAAB team catalog | **Missing.** 0 teams in October, and no later change on `main` adds them. Needed before NCAAB picks can be matched to teams. Owner: Data capacity |
| Plan, spending and the key | **Griff** |

Keep to one open governance or reliability lane beside product work, and only when it blocks production,
repeatedly strands lanes or threatens data truth. Record other findings in `plan-lessons.md`.

---

## 6. Limits to fix before relying on these

| Limit | Why it matters |
|---|---|
| Line alerts read at most 10,000 rows and compare with the oldest price in the hour | They can miss games and understate a move. Fix before line alerts go live |
| The research board reads the newest 5,000 rows | Less than one full NBA save, so most players would be missing |
| Hedge detection looks back 15 minutes and needs two providers | One provider can never produce a match |
| `alert-notification-service.test.ts` and the injury pass tests don't run in CI | Wire them in with the alert work |

---

## 7. Decisions required from Griff

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| 1 | Human-led launch without a certified prediction model | **Decided by Griff 2026-12-16.** The gate is in `docs/05_operations/LAUNCH_GATE_DEFINITION.md`. It authorizes no deploy, spending or sales | Nothing. The launch itself still needs the gate to pass and Griff's approval |
| 2 | Unit rule | **Decided by Griff 2026-12-16:** 1 to 5 in half steps, everywhere. Code still to fix: the 0.5 minimum in the form and server, and 0.01 to 1,000 in Discord `/pick` | Nothing |
| 3 | Refunds and trial rules | **Decided by Griff 2026-12-16:** [Whop contract](../03_product/WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md) section 6. One trial per person, within what Whop can enforce. Buying VIP early starts it right away, and leftover trial days aren't added | Nothing. The sale still waits for the Whop setup work and the launch gate |
| 4 | How much personal access to cappers does each tier get? Also, which area of Discord is the VIP+ lounge, who may host live sessions, and are full podcast episodes public? | Promise no personal access until Griff decides. Decide the lounge and hosts when VIP+ is designed, and the podcast when its format is chosen | Any promise of personal access; VIP+ |
| 5 | Odds plan, spending and key; applying the two migrations to production; each deploy | Handled one at a time, as each is ready | Live data |
| 6 | Member delivery | After Step 3 | Launch |
| 7 | A second capper identity | Before launch | More than one capper |
| 8 | PR #1775 is a production database change | Handle it in its own order | That PR only |

**Facts to verify.** These need a check, not a decision from Griff:

| Fact | Why it matters | Owner |
|---|---|---|
| Which leagues have injury status, and where lineups can come from | **Open launch blocker.** A league launches only when its injury and lineup source is proven, and at least one such league is needed to launch at all. Check each league's first real reply before considering another source. No spending now | Alerts |
| Whether Whop can limit people to one trial, when it removes a role after a trial or refund, and whether VIP stays when a trial ends | The trial doesn't go on sale until this is checked | Commerce and cappers |
| What each tier can really open in live Discord, and who moderates | Checked with real member accounts | Commerce and cappers |
| How members get support, and who answers | A test request must be answered before launch | Commerce and cappers |
| Whether storage and speed hold for six leagues on live data | Measure one league first | Data capacity |

Settled by the PM on 2026-12-16, with no change to a reserved decision:

- Griff requires relevant injury and lineup updates at launch. Applied by league: a league launches only when
  its source is proven, and the launch waits until at least one league has one (first fact above).
- The provider lock stays strict. Each supplement is approved by name, by Griff.
- Automatic approval of system picks by an agent won't be built. Griff approves each one.

---

## 8. Containment and production safety

- **`deploy.yml` accepts three containment modes:** `active`, `parked` and `human-capper`. Anything else
  stops the deploy. Setting `UNIT_TALK_SGO_INGESTION_ENABLED` to `true` turns `human-capper` into
  `human-capper-data`, with limited odds collection, at the next deploy (#1949).
  `human-capper` runs the worker with the collector and the system-pick machine off, and allows one target,
  `official-picks`.
- **Read the mode from the newest successful `Deploy` run's**
  `{"event":"syndicate_machine_mode.validated","mode":…}` line, never from memory. **A newer failed run may still
  have changed production.** If its `Promote all production containers` step succeeded, read that run instead: its
  job log shows what was promoted. The `Ops — Supervisor Status` workflow shows what is running now.
- **`human-capper` cannot deliver on its own.** Its target has its own live switch, and `isKilled()` fails
  closed for a target with no row.
- **Grading is deliberately not contained** (`UNIT_TALK_GRADING_CRON_AUTORUN=true`).
- **Four separate steps:** a merge is not a migration apply; an apply is not a deploy; a deploy is not a
  delivery release.
- **All planned work lands by pull request on green CI.** Required checks on `main` since
  2026-12-30: `verify` and `independent-review`. The rules are in `CLAUDE.md`, "Merging".

---

## 9. Authoritative pointers

| Question | Authority |
|---|---|
| Is Unit Talk production-ready? | `docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md`, the **only** readiness threshold |
| Mission, reserved decisions, stop conditions | `docs/mission/intent.md` |
| Required outcomes and the contract index | `docs/mission/spec.md` |
| What is built, and how we compare | `docs/03_product/COMMERCIAL_FEATURE_LEDGER.md` |
| Membership, tiers, entitlements | `docs/03_product/MEMBERSHIP_PRODUCT_CONTRACT.md` |
| Smart Form product intent | `docs/03_product/smart-form/intent.md` |
| Command Center | `docs/03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md` |
| Execution truth, merge authority | `EXECUTION_TRUTH_MODEL.md`; `CLAUDE.md`, "Merging" |
| Migration workflow | `docs/05_operations/DB_MIGRATION_WORKFLOW.md` |

---

## 10. Lessons that change how we act

- **A limit is not a capacity.** PostgREST returns at most 1,000 rows; page with an ordered `range`.
- **The governed cohort is `metadata ? 'distributionMode'`.** Most rows in `picks` are CI fixtures, and a
  wrong filter fails silently.
- **A migration rollback must refuse before it deletes.**
- **A merged repair is not a running repair.** A successful `Deploy` run shows what was released.
  A failed one may have promoted first, as on 2026-12-16: check its job log, then the status workflow.
- **Staging is one shared resource.** If a full CI run hits a timeout, rerun the whole attempt once with
  staging idle, never `--failed` on `ci.yml`.
- **Don't choose a lane type to avoid a concurrency rule.** That is an operating-model change.

More in [`plan-lessons.md`](plan-lessons.md).
