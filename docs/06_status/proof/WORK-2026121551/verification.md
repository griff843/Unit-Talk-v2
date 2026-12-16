# PROOF: WORK-2026121551

MERGE_SHA: pending merge

Issue: WORK-2026121551
Tier: T1
result: pass
Verified source commit: aef5ac8c41efc5f3551d15db7afed368afef99ee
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

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49923251623, "Ephemeral DB proof", on aef5ac8c41efc5f3551d15db7afed368afef99ee. The databases were on the runner. No staging, no production.

```text
Fresh install + live suites (job 153867242582): 37 suites, 305 tests, all pass, none skipped
Upgrade from production schema + live suites (job 153867242622): 37 suites, 305 tests, all pass, none skipped
```

The totals are the sum of every suite line in each job's log.

### Focused tests, lint and type-check on aef5ac8c41efc5f3551d15db7afed368afef99ee

```text
apps/ingestor/src/heartbeat.test.ts # tests 9 # pass 9 # fail 0 # skipped 0
apps/worker/src/healthcheck.test.ts # tests 16 # pass 16 # fail 0 # skipped 0
scripts/ci/deploy-parked-mode.test.ts # tests 79 # pass 79 # fail 0 # skipped 0
scripts/ops/workflow-hardening.test.ts # tests 120 # pass 120 # fail 0 # skipped 0
eslint ok   (the five changed TypeScript files)
type-check rc=0
```

### Broken on purpose

Each line changes one thing in a copy of aef5ac8c41efc5f3551d15db7afed368afef99ee, then runs that file's tests.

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

### Independent review

The reviewer approved this exact patch, sha256 1f1610fdc2e161f33c2ed3fa7163ded55a2d86be7773078fee7b24d86345e331, with no required changes. They ran the same three service and deploy test files themselves and read the logs of the real-image run.

## Verification

The commands and their output are above. **Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` and the temporary-database suites on the PR head.

## Runtime Verification

On aef5ac8c41efc5f3551d15db7afed368afef99ee: the temporary-database run above. The real-image run used the same two service files. Nothing was deployed, and no staging or production system was read or changed.

## Known limits

- The deploy step was tested against a stand-in. Its first real run is the next deploy.
- A service that runs for well over a minute between crashes can still pass the deploy check.
- No test fails if only the ingestor's first health write is removed, because the repeat write follows within 15 seconds. The effect would be a health file that appears up to 15 seconds later.
- Grading-cron would also end if it were switched off. No deploy switches it off.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1953
