# PROOF: WORK-2026121520

MERGE_SHA: 75c14313ed59866b7fa76043022a3f9aa40c0ee9

Issue: WORK-2026121520
Tier: T1
result: pass
Verified source commit: 90ff789ebe9fe199b74ebc6a57e72733bab92349
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)
Deploy: NOT RUN

## ASSERTIONS:

- [x] With the new variable unset or `false`, the deploy writes the same settings as before for every existing mode.
- [x] The data-only mode starts only with explicit leagues, a poll interval, valid limits and the alert webhook.
- [x] In that mode, delivery is identical to human-capper, and results, automatic pick-making and history cleanup are off.
- [x] Line-movement alerts save and post nothing unless the new variable is exactly `true`.
- [x] Every rollback leaves ingestion off.
- [x] Each deliberate breakage is caught by a named test.
- [ ] **Not proven here:** the full suite on this commit (PR CI), a real deploy, a real server, real SGO data, and the production checks in the activation steps.

## EVIDENCE:

### What was tested

The 11 changed files on this branch have the same sha256 as the files in the tested copy, tree 4f9d06af15e617c026156ad783f06b920f0d0669. That copy was PR 1948's head 48fd790d06a888c5d0a37bf781d711367869c978 with this patch. It had no credentials. Compared with that copy, this branch differs only in lane records, the work order, proof notes and the one test file below.

### Focused tests, 2026-12-16T15:07:20Z to 2026-12-16T15:08:28Z

```text
tree 4f9d06af15e617c026156ad783f06b920f0d0669
2026-12-16T15:07:20Z
scripts/ci/deploy-parked-mode.test.ts: # tests 58 # pass 58 # fail 0 # skipped 0 
scripts/ci/deploy-config-rollback.test.ts: # tests 30 # pass 30 # fail 0 # skipped 0 
scripts/ci/ingestor-alert-wiring.test.ts: # tests 3 # pass 3 # fail 0 # skipped 0 
scripts/ingestor-alert-check.test.ts: # tests 46 # pass 46 # fail 0 # skipped 0 
scripts/deploy-check.test.ts: # tests 8 # pass 8 # fail 0 # skipped 0 
scripts/ci/nextjs-deploy-wiring.test.ts: # tests 54 # pass 54 # fail 0 # skipped 0 
eslint ok, 5 files
2026-12-16T15:08:28Z
```

These tests run the real scripts taken from `deploy.yml`, `rollback.sh` and the alert workflow, with stand-ins for `ssh`, `docker` and the network.

### Existing modes are unchanged

The old and new "Write .env.production" scripts ran with the same inputs, for both the canary and the production job. Each line is one mode with full settings, and the last line counts every case.

```text
canary parked exit 0 1633 bytes 0e34927262de
canary human-capper exit 0 1654 bytes e9d116a2bddb
canary active exit 0 1634 bytes c1e9afd2f4fa
canary junk exit 1 0 bytes e3b0c44298fc
canary (empty) exit 1 0 bytes e3b0c44298fc
promote parked exit 0 1633 bytes 0e34927262de
promote human-capper exit 0 1654 bytes e9d116a2bddb
promote active exit 0 1634 bytes c1e9afd2f4fa
promote junk exit 1 0 bytes e3b0c44298fc
promote (empty) exit 1 0 bytes e3b0c44298fc
50 cases byte-identical to main
```

### Rules broken on purpose, 2026-12-16T15:21:05Z to 2026-12-16T15:37:10Z

```text
2026-12-16T15:21:05Z
caught | mode | base-mode check | 1 | WORK-2026121520: the mode is off unless the variable is exactly true, and only on top of human-capper
caught | mode | poll check | 1 | WORK-2026121520: every missing or invalid setting refuses the deploy
caught | mode | retention flag | 2 | WORK-2026121520 canary: data mode differs from human-capper only by ingestion settings, so delivery is identic
caught | mode | readiness target assert | 1 | EXECUTABLE WORK-2026121520: production readiness fails on every single wrong value, by either reading
caught | mode | rollback excludes ingestor | 1 | WORK-2026121520: when the edit fails, rollback names every other service and never starts the ingestor
caught | mode | junk value arm | 1 | WORK-2026121520: the mode is off unless the variable is exactly true, and only on top of human-capper
caught | results | production writer: default on | 3 | WORK-2026121520 promote: data mode differs from human-capper only by ingestion settings, so delivery is identi
caught | results | production: setting left behind in other modes | 3 | WORK-2026121520 promote: data mode differs from human-capper only by ingestion settings, so delivery is identi
caught | results | ingestor: still asks for results | 1 | WORK-2026121520: with data-mode settings loaded, the ingestor asks for no results and starts no grading, but k
caught | monitor | off by default | 2 | parked ingestion without a declaration is still CRITICAL (fail closed)
caught | line alerts | view saves anyway | 3 | alerts off: a real move is found but not saved or posted, and both runs are recorded
caught | line alerts | cooldown read broken | 1 | the read-only alert table saves nothing, refuses the two other writes and passes every read through
caught | server size | wrong memory column | 1 | reclaim prints the server memory and CPU count, and neither can fail it
caught | mode | posture check | 1 | WORK-2026121520: the mode is off unless the variable is exactly true, and only on top of human-capper
caught | mode | webhook check in verify | 1 | WORK-2026121520: every missing or invalid setting refuses the deploy
caught | mode | scanner flag | 2 | WORK-2026121520 canary: data mode differs from human-capper only by ingestion settings, so delivery is identic
caught | mode | a switch write sneaks in | 1 | WORK-2026121520: no deploy, rollback or alert command writes a delivery switch
caught | mode | rollback scale fallback | 1 | WORK-2026121520: when the edit fails, rollback scales the ingestor to zero if the list cannot be read and neve
caught | results | verify: TRUE also turns results on | 1 | WORK-2026121520: results stay off unless their own variable is exactly true
caught | results | canary writer: any value turns on | 1 | WORK-2026121520 canary: only the exact word collect turns results on, and turning them off again leaves nothin
caught | results | readiness: expects on by default | 3 | EXECUTABLE WORK-2026121520: production readiness passes on the exact data-mode settings
caught | results | ingestor: reads the setting another way | 1 | WORK-2026121520: with data-mode settings loaded, the ingestor asks for no results and starts no grading, but k
caught | monitor | parked changed too | 1 | results off never changes a verdict under the parked posture
caught | line alerts | old moves retried while off | 1 | alerts off: an undelivered move saved earlier is not retried, and stays for a live pass
caught | line alerts | list options dropped | 1 | the read-only alert table saves nothing, refuses the two other writes and passes every read through
caught | server size | no cpu line | 1 | reclaim prints the server memory and CPU count, and neither can fail it
caught | mode | image tag check | 1 | WORK-2026121520: an image tag that is not the workflow commit is refused
caught | mode | clear id check | 1 | WORK-2026121520: every missing or invalid setting refuses the deploy
caught | mode | target pin (both) | 3 | UTV2-1923: human-capper mode names its one target literally, not from a secret
caught | mode | kill switch ignores missing row | 1 | WORK-2026121520: with data-mode settings loaded, both delivery switches still decide, and default to stopped
caught | mode | rollback stops ingestor | 2 | WORK-2026121520: when the edit fails, rollback names every other service and never starts the ingestor
caught | results | verify: results on by default | 1 | WORK-2026121520: results stay off unless their own variable is exactly true
caught | results | production writer: any value turns on | 2 | WORK-2026121520 promote: only the exact word collect turns results on, and turning them off again leaves nothi
caught | results | readiness: setting not checked | 2 | EXECUTABLE WORK-2026121520: production readiness requires results off, or on only when asked for
caught | monitor | skipped in every mode | 1 | results count as off only in data-only mode without its results switch
caught | monitor | switch not passed | 1 | the freshness monitor reads the same two variables as the deploy, and uses them
caught | line alerts | never live | 4 | scheduled pass induces a line movement, persists it, notifies canary, and records both runs
caught | line alerts | misspelled variable goes live | 1 | WORK-2026121520: line-movement posts are live only when the variable is exactly true
caught | server size | cpu failure ends step | 1 | reclaim prints the server memory and CPU count, and neither can fail it
caught | mode | retention guard check | 6 | WORK-2026121520: the verify step resolves human-capper-data and logs the settings
caught | mode | writer name list (both) | 2 | WORK-2026121520 canary: data mode refuses a smuggled, missing or unmapped setting
caught | mode | shared-map refusal (both) | 3 | UTV2-1923: human-capper mode refuses to deploy with a SHARED official-picks mapping
caught | mode | recap gate ignores posts switch | 1 | WORK-2026121520: with data-mode settings loaded, both delivery switches still decide, and default to stopped
caught | mode | alert switch | 1 | WORK-2026121520: line-movement posts are live only when the variable is exactly true
caught | results | verify: output carries the word true | 1 | WORK-2026121520: results stay off unless their own variable is exactly true
caught | results | canary writer: setting not written | 2 | WORK-2026121520 canary: data mode differs from human-capper only by ingestion settings, so delivery is identic
caught | results | choice not handed to canary | 1 | WORK-2026121520: the results choice is handed from verify to canary to promote
caught | monitor | never skipped | 1 | results off skips only the results check: everything else still pages
caught | monitor | results variable not bound | 1 | the freshness monitor reads the same two variables as the deploy, and uses them
caught | line alerts | pass skipped while off | 3 | alerts off: a real move is found but not saved or posted, and both runs are recorded
caught | line alerts | missing variable goes live | 1 | WORK-2026121520: line-movement posts are live only when the variable is exactly true
caught | mode | league check | 1 | WORK-2026121520: every missing or invalid setting refuses the deploy
caught | mode | writer missing-name (both) | 2 | WORK-2026121520 canary: data mode refuses a smuggled, missing or unmapped setting
caught | mode | readiness exec compare | 1 | EXECUTABLE WORK-2026121520: production readiness fails on every single wrong value, by either reading
caught | mode | env opens the recap gate | 1 | WORK-2026121520: with data-mode settings loaded, both delivery switches still decide, and default to stopped
caught | mode | budget validator | 1 | WORK-2026121520: every missing or invalid setting refuses the deploy
caught | results | verify: odd value gives no warning | 1 | WORK-2026121520: results stay off unless their own variable is exactly true
caught | results | production writer: setting not written | 3 | WORK-2026121520 promote: data mode differs from human-capper only by ingestion settings, so delivery is identi
caught | results | choice not handed to promote | 1 | WORK-2026121520: the results choice is handed from verify to canary to promote
caught | monitor | always skipped | 2 | parked ingestion without a declaration is still CRITICAL (fail closed)
caught | monitor | ingestion variable not bound | 1 | the freshness monitor reads the same two variables as the deploy, and uses them
caught | line alerts | steam write allowed | 1 | the read-only alert table saves nothing, refuses the two other writes and passes every read through
caught | line alerts | fixed live value | 1 | WORK-2026121520: line-movement posts are live only when the variable is exactly true
caught | mode | repeat-league check | 1 | WORK-2026121520: every missing or invalid setting refuses the deploy
caught | mode | writer webhook (both) | 2 | WORK-2026121520 canary: data mode refuses a smuggled, missing or unmapped setting
caught | mode | readiness inspect pairs | 1 | EXECUTABLE WORK-2026121520: production readiness fails on every single wrong value, by either reading
caught | mode | rollback edit | 3 | WORK-2026121520: rollback turns ingestion off with a snapshot that had it on, including an active-mode one
caught | mode | storage limit validator | 1 | WORK-2026121520: each storage limit is optional, passed through when valid, and refuses the deploy when not
caught | results | canary writer: default on | 2 | WORK-2026121520 canary: data mode differs from human-capper only by ingestion settings, so delivery is identic
caught | results | canary: setting left behind in other modes | 3 | WORK-2026121520 canary: data mode differs from human-capper only by ingestion settings, so delivery is identic
caught | results | ingestor: still starts grading | 1 | WORK-2026121520: with data-mode settings loaded, the ingestor asks for no results and starts no grading, but k
caught | monitor | odd value counts as on | 1 | results count as off only in data-only mode without its results switch
caught | line alerts | moves saved while off | 3 | alerts off: a real move is found but not saved or posted, and both runs are recorded
caught | line alerts | notified write allowed | 1 | the read-only alert table saves nothing, refuses the two other writes and passes every read through
caught | server size | no memory line | 1 | reclaim prints the server memory and CPU count, and neither can fail it
TOTAL mode: 31 of 31
TOTAL results: 19 of 19
TOTAL monitor: 9 of 9
TOTAL line alerts: 12 of 12
TOTAL server size: 4 of 4
ALL 75 not caught 0
2026-12-16T15:37:10Z
```

The number after each name is how many named tests failed.

### Emergency stop

Run on 2026-12-15 by another session, on a throwaway compose project with the production compose file from main at that time. After the full procedure, the real ingestor image made no provider request in the next 25 seconds, in 3 of 3 runs. With a stand-in image, nothing came back after a Docker restart or the key repair workflow's restart commands. A later `up -d` created the container again with ingestion off. Not tested: a full host reboot, the production host, or the usage-limit code, which was not in that image.

### One older test corrected after the first CI run

CI run 49857798058 on head 981c94b4e59d2772ccd8420743a752c0e5f8f608 failed in `verify` on one test, "warns that a subsequent deploy reverts the containment" in `scripts/ci/ops-p0-containment-workflow.test.ts`. It required that `deploy.yml` never mention `BOARD_PICK_WRITER_ENABLED`. The order requires the data-only mode to write that setting as `false` and to check it in production.

Only that test changed, in its own commit. It now allows exactly three lines: `false` once in each settings writer, inside the data-only block, and once in production readiness. The file is outside this lane's list, so it needs a `scope-override/v1` comment on the PR head.

```text
eslint ok
containment: # pass 21 # fail 0
BREAK flag on in one writer -> # pass 20 # fail 1
BREAK flag from a setting -> # pass 20 # fail 1
BREAK also written for every mode -> # pass 20 # fail 1
BREAK one writer sets it outside the block, same text -> # pass 20 # fail 1
BREAK readiness no longer checks -> # pass 20 # fail 1
```

53 test files that mention the changed files or the workflows were then run on the copy without credentials. 51 passed. This test failed, before its correction. `deploy-parked-mode.test.ts` failed because the copy still held an earlier deliberate breakage. With that removed and a first version of the correction in place, all 10 files that mention `deploy.yml` passed.

### Independent review

The aos-workforce session approved patch sha256 `4a4a0dca02c5417e9966d4a2608c9978d06eb4079e2754e98b44e11d11b2f279` and order sha256 `668f14c257da853fa6a725a9e09b0b734c9611174ea5fe5658e8bb9aed2a2ae1`, with no required changes. It ran the three server-size lines itself. It did not rerun the tests or the breakages.

The same session approved the one-test correction, patch sha256 `023de67299ddc3a6d7b8d22346f58ddd41b5eb6c31539c0309b8845e149cbc52`, with no changes. It reported running the corrected test file, 21 of 21 passing, and three breakages of its own, each caught.

## Verification

The commands and their output are above. **Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` on the PR head.

## Runtime Verification

None before the merge, on 90ff789ebe9fe199b74ebc6a57e72733bab92349. This change has no database or service code. Nothing was deployed, and no staging or production system was read or changed.

## Known limits

- **Line-movement alerts change at the merge, not at a deploy,** because that workflow runs from `main`.
- **Readiness proves settings, not data.** An ingestor stopped by its budget is still healthy. The runbook names the checks for real flow.
- **After a hard kill,** a new ingestor can wait up to 5 minutes before it makes a request.
- **The server-size lines** print nothing if the server has no release record.
- **The variable takes effect only at a deploy.** For anything urgent, use the emergency stop.

## Merge SHA Binding

Merge SHA: `75c14313ed59866b7fa76043022a3f9aa40c0ee9`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1949
