# Diff summary: WORK-2026122612

Verified source commit: `d23c917604fc8b63f02b0779aa4a536bea8682c2`. Smart Form code and tests: 5 files, 102 insertions, 1 deletion. The order, lane records and this proof are not counted.

| File | Change |
|---|---|
| `.ops/work/WORK-2026122612.md` | The order. |
| `apps/smart-form/lib/offer-market.ts` | An exact table from market id to stat name. A player price for part of the game, or with no known market, is not listed. |
| `apps/smart-form/lib/form-utils.ts` | Uses the table before the word match. |
| `apps/smart-form/app/submit/components/BetForm.tsx` | Before a market is chosen, the book status looks at all of the book's prices. |
| `apps/smart-form/test/form-utils.test.ts`, `apps/smart-form/test/offer-market.test.ts` | Unit tests. |

No API, database, migration or delivery change.

## SHA Binding

Merge SHA: 33fbf363726b490239bb3462050106fa5c04f5ed
PR: https://github.com/griff843/Unit-Talk-v2/pull/2058
