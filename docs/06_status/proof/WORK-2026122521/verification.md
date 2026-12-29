# PROOF: WORK-2026122521

MERGE_SHA: pending merge

Issue: WORK-2026122521
Tier: T1 (migration)
Result: INCOMPLETE. Two required runs are missing, so this PR can't be merged on this proof.

## ASSERTIONS:

- [x] A day is removed only after its archived copy has been loaded back and every column of every row has matched.
- [x] A copy that doesn't match, a day still inside the 14 days, a day that changed after it was planned, and a day with unfinished closing prices are refused.
- [x] A day an unsettled pick may need is refused, at planning and again at removal, including when the pick changes in between.
- [x] A removed day can be loaded back from the archive, and it matches.
- [x] The April price table is emptied only when all of its days have matched.
- [x] Both migrations apply, roll back and apply again with the same schema.
- [x] The merge removes nothing. The daily removal job stays off unless `UNIT_TALK_PRICE_REMOVAL` is `daily`.

## EVIDENCE:

```text
source_head=9cbd7e9d48f33d653c189edee4f93ecc5f6fa087
whole_day_test={"source":"attach","rows":12000,"archive_bytes":247838,"bytes_freed":3768320,"ms":{"seed":135,"archive":592,"plan":78,"prove":174,"remove":82,"restore":203}}
static_tests={"tests":10874,"pass":10854,"fail":0,"skipped":19,"todo":1}
staging_run=NOT_RUN parity_run=NOT_RUN production_ddl_applied=false
```

## Verification

All of these ran on `9cbd7e9d48f33d653c189edee4f93ecc5f6fa087`, except the two marked NOT RUN.

- [Schema round-trip drill (scratch Postgres — all new migrations)](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900134/job/162169851000): PASS. Both migrations up, down and up again, then the whole-day test.
- [Fail-closed precondition drill (scratch Postgres)](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900134/job/162169851451): PASS. 20261228150000 refuses when its objects exist and applies when they don't. 20261228052553 creates nothing and is exempt by its marker.
- [pr-static](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900048/job/162169852143): PASS. 10854 of 10874 tests passed, 19 skipped, 1 to do, 0 failed.
- [verify](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900048/job/162173221637): PASS.
- [ephemeral-db-proof / Fresh install + live suites](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900048/job/162169852607): PASS.
- [ephemeral-db-proof / Upgrade from production schema + live suites](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900048/job/162169852675): PASS.
- [ephemeral-db-proof / Upgrade leg catches a breaking migration (mutation)](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900048/job/162169852719): PASS.
- [ephemeral-db-proof / Cancellation-recovery drill](https://github.com/griff843/Unit-Talk-v2/actions/runs/52424900048/job/162169852824): PASS.
- Writable DB proof (staging only): NOT RUN.
- Live Schema Parity: NOT RUN. Switched off since 2026-12-23T06:22:02Z.

Known and not required: the return review packet lists `retention-day.live.test.ts` as missing from the `package.json` test scripts. The migration workflow runs it.

## Not proved

- The staging run is missing on this commit. It needs one run of the Staging DB Proof workflow.
- Live Schema Parity is missing on this commit. The workflow has been switched off since 2026-12-23T06:22:02Z, so GitHub starts no run.
- The production archive has not been compared with production.
- CI used 12,000 rows. A real day has up to 3 million.
- No price row was removed from production, and 20261228150000 was not applied there. Those are separate decisions for Griff. The eight indexes in 20261228052553 were already dropped there on 2026-12-28.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2073
Execution SHA: 9cbd7e9d48f33d653c189edee4f93ecc5f6fa087
