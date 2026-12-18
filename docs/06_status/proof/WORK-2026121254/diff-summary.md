# Diff summary: WORK-2026121254

Scheduled Discord recaps move from a fixed UTC schedule to US Eastern time (`America/New_York`, DST-aware).

| File | Change |
|---|---|
| `apps/api/src/recap-service.ts` | Recap windows close at 11:00 ET and labels name ET dates. UTC collision handling removed. Counts picks left out by the delivery stop. Failed posts return a cause (HTTP status or network error) with the bot token removed. |
| `apps/api/src/recap-scheduler.ts` | Daily 11:00 ET every day, weekly Monday 18:00 ET, monthly 11:00 ET on the 1st, each its own post. One shared path for the minute tick and the startup catch-up. UTC-to-ET transition rules, including outbox rows that prove an old post, and a skip record for a leftover part that comes due while the stop is on. Run details record `posted`, `no_settled_picks` or `skipped_delivery_stop`. Every failure logs period, window, step and cause. |
| `apps/api/src/recap-service.test.ts` | Existing fixtures re-timed. New schedule, window, transition, delivery-stop and failure tests. They live here, not in the `recap-schedule-et.test.ts` named by the work order, because this file is already wired into `pnpm test`. |
| `apps/api/src/t1-proof-utv2-1923-human-capper-delivery.test.ts` | Fixture times only. |
| `apps/api/src/server.test.ts` | Two recap-route fixtures settle inside the current window instead of at a fixed UTC hour. Added to scope on 2026-12-15 with Griff's approval, relayed by the PM. |
| `docs/05_operations/RECAP_CONTRACT.md` | ET schedule, windows, dedup, transition and delivery-stop rules. |
| `docs/05_operations/T1_DISCORDRECAPS_ACTIVATION_CONTRACT.md` | Section 4 schedule and window text, citing the owner decision of 2026-12-12. |
| `docs/05_operations/SCHEDULED_TASKS_INVENTORY.md` | Recap scheduler row. |
| `.ops/work/WORK-2026121254.md` | Work order, with the PM amendment of 2026-12-15. |

Unchanged: recap eligibility guards, P/L and ROI arithmetic, the per-pick settlement recap in `grading-service.ts`, delivery switches, deploy workflow, environment configuration and database schema.

## SHA Binding

Merge SHA: cc9f05c49491b92863b56428053398a7eb058080
PR: https://github.com/griff843/Unit-Talk-v2/pull/1935
