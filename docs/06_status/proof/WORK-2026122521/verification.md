# PROOF: WORK-2026122521

MERGE_SHA: pending merge

Issue: WORK-2026122521
Tier: T1 (migration)
Result: pass before merge. Production's schema comparison is pending until the migration is applied there.

## ASSERTIONS:

- [x] A day is removed only after its archived copy has been loaded back and every column of every row has matched.
- [x] A copy that doesn't match, a day still inside the 14 days, a day that changed after it was planned, and a day with unfinished closing prices are refused.
- [x] A day an unsettled pick may need is refused, at planning and again at removal, including when the pick changes in between.
- [x] A removed day can be loaded back from the archive, and it matches.
- [x] The April price table is emptied only when all of its days have matched.
- [x] The migration applies, rolls back and applies again with the same schema.
- [x] The merge removes nothing. The daily removal job stays off unless `UNIT_TALK_PRICE_REMOVAL` is `daily`.

## EVIDENCE:

```text
source_head=8946340380d16f587a62cf641b29f0d99a52d3db
whole_day_test={"source":"attach","rows":12000,"archive_bytes":247882,"bytes_freed":3768320,"ms":{"seed":229,"archive":811,"plan":130,"prove":812,"remove":134,"restore":776}}
static_tests={"tests":10919,"pass":10899,"fail":0,"skipped":19,"todo":1}
parity_run=52746946361 parity_job=163254025216 parity_state=PENDING_POST_DEPLOY production_ddl_applied=false (20261228150000)
```

## Verification

All of these ran on `8946340380d16f587a62cf641b29f0d99a52d3db`.

- [Schema round-trip drill (scratch Postgres — all new migrations)](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946369/job/163253950589): PASS. The migration up, down and up again, then the whole-day test.
- [Fail-closed precondition drill (scratch Postgres)](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946369/job/163253950486): PASS. 20261228150000 refuses when its objects exist and applies when they don't.
- [pr-static](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946513/job/163253951962): PASS. 10899 of 10919 tests passed, 19 skipped, 1 to do, 0 failed.
- [verify](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946513/job/163258235284): PASS.
- `pr-static` runs `pnpm verify:static`, the static part of `pnpm verify`. The database parts are the runs listed here.
- [ephemeral-db-proof / Fresh install + live suites](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946513/job/163253953027): PASS.
- [ephemeral-db-proof / Upgrade from production schema + live suites](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946513/job/163253952916): PASS.
- [ephemeral-db-proof / Upgrade leg catches a breaking migration (mutation)](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946513/job/163253952587): PASS.
- [ephemeral-db-proof / Cancellation-recovery drill](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946513/job/163253952821): PASS.
- [Writable DB proof (staging only)](https://github.com/griff843/Unit-Talk-v2/actions/runs/52748501637/job/163259241025): PASS. `pnpm test:db` ran against staging.
- [Live Schema Parity](https://github.com/griff843/Unit-Talk-v2/actions/runs/52746946361/job/163254025216): FAIL, as expected before the apply. The trusted-code check, the scratch apply, the comparison and the upload passed. Only the drift gate failed, on 26 differences, all from this migration's own objects.

Known and not required: the return review packet lists `retention-day.live.test.ts` as missing from the `package.json` test scripts. The migration workflow runs it.

## Not proved

- The production archive has not been compared with production.
- CI used 12,000 rows. A real day has up to 3 million.
- No price row has been removed from production, and 20261228150000 has not been applied there. Both are separate decisions for Griff. Only its unused index was already dropped there by hand on December 29 (ET).

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2073
Execution SHA: 8946340380d16f587a62cf641b29f0d99a52d3db
