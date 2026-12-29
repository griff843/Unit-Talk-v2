# Diff summary: WORK-2026122802

Verified source commit: `4857a12beb22e5563d55d36b994da27f3d4ee8f0`. The lane record, sync file and this proof are not listed.

| File | Change |
|---|---|
| `.ops/work/WORK-2026122802.md` | The order. |
| `apps/ingestor/src/sgo-team-ids.ts` | The reviewed list from SGO team ids to our teams, and the function that swaps them. |
| `apps/ingestor/src/ingest-league.ts` | Swaps the team ids on games and on results before anything is linked. |
| `apps/ingestor/src/ingestor-runner.ts` | Accepts the two college leagues when they are named. The default list is unchanged. |
| `apps/ingestor/src/sgo-request-contract.ts` | College joins the leagues whose live collection is limited to the three full-game lines. |
| `apps/ingestor/src/sgo-request-contract.test.ts` | College tests. |
| `apps/api/src/smart-form-validation.test.ts`, `apps/smart-form/test/offer-market.test.ts` | One Smart Form test each. |
| `apps/ingestor/CLAUDE.md`, `docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md`, `docs/CODEBASE_GUIDE.md` | The league lists. |

No migration, setting, deployment or delivery change. The deploy check still refuses both leagues.

## SHA Binding

Merge SHA: 453b3b67616ac4300e45048eafe6398d5966564f
PR: https://github.com/griff843/Unit-Talk-v2/pull/2070
