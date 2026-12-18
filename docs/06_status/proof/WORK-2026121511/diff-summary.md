# Diff summary: WORK-2026121511

A finished game settles the right pick, for every bet type.

| File | Change |
|---|---|
| `apps/api/src/grading-service.ts` | Finds a pick's game by its id, by its two verified teams and date, or by name and date. Holds doubleheaders, third teams and moved games. Records which rule chose the game. Holds a moneyline pick whose type names part of a game. |
| `apps/api/src/pick-market-key.ts` (new) | Only a full-game moneyline name becomes `moneyline`. |
| `apps/api/src/submission-service.ts` | Saves a game id from a name only when the dates match, and marks that id so grading matches again. |
| `apps/api/src/smart-form-validation.ts` | Refuses a Smart Form spread, total or over/under with no line. |
| `apps/ingestor/src/entity-resolver.ts` | Links a feed team only by SGO's id. Reads cancelled and postponed games. Reports teams that are missing from the catalog. |
| `apps/ingestor/src/results-resolver.ts` | Saves a signed margin per team. Holds doubtful scores, possible shootouts and games whose linked teams are not the two SGO names. Records a changed score once. |
| `apps/ingestor/src/line-drop-alerter.ts`, `apps/ingestor/src/ingest-league.ts` | One message for missing teams and one for each held game. A change of market kinds at a losing book is saved, so a restart still sends the recovery message on time. |
| `apps/api/src/grading-service.test.ts`, `submission-service.test.ts`, `smart-form-validation.test.ts`, `apps/ingestor/src/entity-resolver.test.ts`, `results-resolver.test.ts`, `ingestor.test.ts` | Tests for each rule. |
| `apps/api/src/t1-proof-utv2-1886-settlement-batch.test.ts`, `scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts` | Four new real-database cases. |
| `scripts/ops/track-only/sgo-journey-proof.ts` | Its pick now states a date, which name matching requires. |
| `.ops/work/WORK-2026121511.md` | The work order. |

No schema change. `package.json` is unchanged.

## SHA Binding

Merge SHA: 7d143d4e2deaf492f516cd3cb7bcc5635abffa0b
PR: https://github.com/griff843/Unit-Talk-v2/pull/1945
