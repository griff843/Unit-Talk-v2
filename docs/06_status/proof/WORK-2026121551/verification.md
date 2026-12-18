# PROOF: WORK-2026121551

MERGE_SHA: 010c7ac0a726fbdf2584bf1a82ea34a0a496aa1e

Issue: WORK-2026121551
Tier: T1
result: pass
Verified source commit: 00ed770b63fb5e8cc30a3fe236c8f956401ff089
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)
Hosted staging: NOT RUN (runs on `main` after the merge)
Deploy: NOT RUN

## ASSERTIONS:

- [x] AC1. The real images, switched off, ran for 10 minutes with the production compose limits: no restarts, always healthy.
- [x] AC2. During that run, a recording stand-in saw no database or provider request, and no connection left either container except to the log collector.
- [x] AC3. Images built from main restart, so the test can fail.
- [x] AC4. Only the switched-off branch of each service changed, and the existing tests for switched-on services pass. **Not run:** real images with a service switched on.
- [x] AC5. A hung worker is killed and restarted. A hung ingestor turns unhealthy.
- [x] AC6 and AC7. The deploy step passes after one restart and fails on a crash loop, a wrong value or a container that never comes up, in all three modes, against a stand-in server.
- [x] AC8. Each breakage the order names makes a named test fail.
- [x] The three files added to the order are limited to what it allows: two register entries, and one check in each of two tests, with a time limit on the second.
- [ ] **Not proven here:** the full suite on this commit (PR CI), and the deploy step against the real server.

## EVIDENCE:

### Real images, switched off

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49889423395, 2026-12-16, on a GitHub runner with made-up settings. It ran on a throwaway branch that is not merged. Both service files there have the same Git blobs as this commit.

```text
fixed images, 10 minutes:
worker restarts=0 state=running health=healthy oom=false exit=0 started=2026-12-16T19:52:13.549510376Z
ingestor restarts=0 state=running health=healthy oom=false exit=0 started=2026-12-16T19:52:13.550156153Z
PASS same start times
PASS never unhealthy
PASS recorder saw no request
PASS no connection from either container except to Loki
PASS recorder sees both control calls
worker killed and restarted after 60s
ingestor unhealthy after 236s
images from main, 3 minutes:
worker restarts=11 state=restarting health=unhealthy oom=false exit=0
ingestor restarts=11 state=restarting health=unhealthy oom=false exit=0
```

### Temporary databases on a GitHub runner

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49928892224, "Ephemeral DB proof", on 00ed770b63fb5e8cc30a3fe236c8f956401ff089. The databases were on the runner. No staging, no production.

```text
Fresh install + live suites (job 153886867914): 37 suites, 305 tests, all pass, none skipped
Upgrade from production schema + live suites (job 153886867671): 37 suites, 305 tests, all pass, none skipped
```

The totals are the sum of every suite line in each job's log.

### Focused tests, lint and type-check on 00ed770b63fb5e8cc30a3fe236c8f956401ff089

```text
apps/ingestor/src/heartbeat.test.ts # tests 9 # pass 9 # fail 0 # skipped 0
apps/worker/src/healthcheck.test.ts # tests 16 # pass 16 # fail 0 # skipped 0
scripts/ci/deploy-parked-mode.test.ts # tests 79 # pass 79 # fail 0 # skipped 0
scripts/ops/workflow-hardening.test.ts # tests 120 # pass 120 # fail 0 # skipped 0
apps/ingestor/src/ingest-fail-closed.test.ts # tests 6 # pass 6 # fail 0 # skipped 0
apps/ingestor/src/ingestor-exit-retention.test.ts # tests 12 # pass 12 # fail 0 # skipped 0
eslint ok   (the seven changed TypeScript files)
type-check rc=0
```

### Broken on purpose

Each line changes one thing in a copy of commit aef5ac8c41efc5f3551d15db7afed368afef99ee, then runs that file's tests. The service, deploy and test files used are identical in this commit.

```text
unchanged, ingestor: pass 9 fail 0
unchanged, worker: pass 16 fail 0
unchanged, deploy step: pass 79 fail 0
ingestor: remove the hold: pass 8 fail 1
worker: remove the hold: pass 15 fail 1
ingestor: remove the parked write entirely: pass 8 fail 1
ingestor: remove the repeat write: pass 8 fail 1
worker: remove the repeat write: pass 15 fail 1
deploy: remove the wait: pass 71 fail 8
deploy: remove the second look: pass 70 fail 9
deploy: allow two restarts: pass 74 fail 5
deploy: read a wrong value again: pass 77 fail 2
ingestor: remove only the first write: pass 9 fail 0   (not caught, see Known limits)
```

### The next lane's patches still apply

The approved patches for the next ingestor lane, five in all, apply in order on top of this commit.

### The order was amended after the start

The owner approved the start with the order at sha256 187011c06def59bd88199aebae13241a8b32e7bf6175457b313de3ff019201cd. The current order is sha256 6b59376efae74354a314cabc363e3e2c04c745d0068161ab7f843ed8c4691f39. The PM approved adding three files: `docs/05_operations/db-writer-classification.json`, `apps/ingestor/src/ingest-fail-closed.test.ts` and `apps/ingestor/src/ingestor-exit-retention.test.ts`. The lane's file lock can't be widened, so the PR also needs a scope comment for these three.

The first PR head, a226ac766b0c6a5224d54556f818e917f75fefea, failed `verify` in CI because the two service test files weren't registered. The full static check, run afterwards, showed that the first of the two old tests also had to change.

### Two old tests that waited for the exit

Each was run against the fix, against the ingestor from main, and against the fix with only the line that keeps the process up removed. Main never logs the switched-off line, so only the last run reaches the second test's check that the process is alive.

```text
with the fix: # pass 18 # fail 0

with main's ingestor: # pass 16 # fail 2
not ok 6 - startup stays up, without a fatal error, when non-autorun has no SGO key
not ok 14 - startup refuses without limits, leagues or a database, and sends SGO nothing

with the hold removed, ingest-fail-closed: # pass 5 # fail 1
not ok 6, expected 42, actual 0
with the hold removed, ingestor-exit-retention: # pass 11 # fail 1
not ok 8, "a switched-off ingestor must stay up", exit code 0
```

### Does anything else wait for a switched-off service to end?

Searched on main: every start of either entry file, every use of the two autorun settings, one-shot container runs, package scripts, CI steps, the deploy and rollback scripts, the supervisors and the runbooks. Only the two tests above waited.

- The scheduled ingestor run and the staging deploy start with autorun on.
- The ingestor supervisor refuses to start when autorun is off. The worker supervisor used to restart a switched-off worker over and over, and now it won't.
- The rollback starts services in the background and doesn't wait for one to end.
- **Changed for developers:** each app's `dev` script now keeps running when the service is switched off, until it is stopped by hand.

### Full static check

`pnpm verify:static` ran in a clean copy with made-up settings from the CI file, on the same nine files as this commit.

```text
$ pnpm verify:static
verify:static rc=0
133 test summaries, every one with # fail 0
the last one: # tests 249 # pass 249 # fail 0 # cancelled 0 # skipped 0
```

### Independent review

The reviewer approved the first six files as a patch, sha256 1f1610fdc2e161f33c2ed3fa7163ded55a2d86be7773078fee7b24d86345e331, with no required changes. On the first PR head they then required two: the register entries, and corrected wording in this proof. The three added files are reviewed on the new PR head.

## Verification

The commands and their output are above. **Not run locally:** `pnpm verify`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` and the temporary-database suites on the PR head.

## Runtime Verification

On 00ed770b63fb5e8cc30a3fe236c8f956401ff089: the temporary-database run above. The real-image run used the same two service files. Nothing was deployed, and no staging or production system was read or changed.

## Known limits

- The deploy step was tested against a stand-in. Its first real run is the next deploy.
- A service that runs for well over a minute between crashes can still pass the deploy check.
- No test fails if only the ingestor's first health write is removed, because the repeat write follows within 15 seconds. The effect would be a health file that appears up to 15 seconds later.
- Grading-cron would also end if it were switched off. No deploy switches it off.

## Merge SHA Binding

Merge SHA: `010c7ac0a726fbdf2584bf1a82ea34a0a496aa1e`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1953
