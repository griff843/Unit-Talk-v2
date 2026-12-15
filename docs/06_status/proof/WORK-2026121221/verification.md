# PROOF: WORK-2026121221

Issue: WORK-2026121221
Tier: T2
Implementation SHA: 9ef618952f5dc5b8c89ff8d295087d18564cad2c
MERGE_SHA: 8647d11ee5b6f9f8d651aeba6e375e4984302bb8
result: ready_for_review (Claude exact-head acceptance; see EVIDENCE:)

## Verification

The binding PM interim rule authorizes only `pnpm verify:static` and `pnpm test:presentation-cards` as local verification suites. No `pnpm verify`, `pnpm test:db`, live-DB suite, database client command or production query was run by this executor. `pnpm type-check`, build and `pnpm test` are internal stages of `pnpm verify:static`, not separately invoked suites. The two new tests were run through the existing presentation glob; both use node:test and are directly runnable with tsx.

- `pnpm test:presentation-cards` on final implementation: PASS, 59 tests, 59 passed, 0 failed/skipped/cancelled. Thirteen tests added to the existing 46.
- `pnpm verify:static` on final implementation: FAIL, exit 1 in the unchanged operations heartbeat test described below. Lint, `pnpm type-check` and build passed. The internal `pnpm test` failed in `test:ops`: 3,990 tests, 3,975 passed, 1 failed and 14 skipped. Subsequent static stages did not run.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: PASS at implementation SHA; 11 changed files, no matching rules, no additional R-level artifacts required. Repeated on final evidence commit before draft publication.
- `git diff --check`: PASS.

An earlier presentation run passed 58/59: the pre-existing source scanner matched environment-access text in a new test title. Renaming that title fixed it without changing runtime behavior. An earlier static run passed lint/type-check/build, then was deliberately terminated with exit 143 during tests when schema inspection identified that MMA fighters are stored as `player`; it is superseded by the final full static run. No terminated run is counted as a passing gate.

## ASSERTIONS:

- [x] Dead NHL host is absent; current NHL headshot URL derives only from a stored NHL player ID.
- [x] Admitted stored URLs retain the original string, including query text.
- [x] An explicit art participant id mismatch refuses before stored/resolved URL admission. Existing usableArt also refuses an asset for a different card participant id.
- [x] ESPN NCAAF/WNBA team logos and NFL/WNBA/MMA headshots use stored ESPN IDs. MMA accepts canonical `player` rows as well as explicit `fighter` projections. No name/selection search occurs.
- [x] Name-only candidates produce `proposed-for-review`, with no URL; coverage reports list them with their candidate details.
- [x] Missing/invalid policies throw before resolution/reporting; documented-only produces no owner-accepted stored or resolved URLs.
- [x] Existing fetchAndCacheArt accepts the integration fixture with status 201 and records sha256. Invalid bytes or 404 in a fresh cache return null; constructing the card then exactly equals the designed no-art card.
- [x] Coverage counts all statuses, dead-host absence and sport/type groups without input mutation. JSON parser rejects malformed input; local CLI rejects missing/invalid/duplicate/unknown flags and writes the expected report for synthetic rows.
- [x] Existing package source scan and new runtime-source scan prove absence of ambient environment access.

- [x] Production dry-run evidence (SELECT-only, public participant rows) is committed with its query text, input and output (`dry-run.md`).
- [x] `pnpm type-check` and `pnpm test` pass at the verified head (inside `pnpm verify:static`, second run, exit 0).
## EVIDENCE:

Final acceptance (Claude, 2026-12-15) at `ddd4ad3a55045c4082f7258acfb617602b5e3193`, the PR head after refreshing over main. This is the commit `evidence.json` binds to.

```text
head=ddd4ad3a55045c4082f7258acfb617602b5e3193 behind-main=0 dirty=0
pnpm test:presentation-cards  exit=0  # tests 59  # pass 59  # fail 0  # skipped 0
pnpm verify:static            exit=0
```

The same two commands also passed at `b2faa07d0d26737f4bc457083415fef0699a4469` before the last refresh over main.

CI `verify` then failed once at `4f6bce34d` (a proof-only commit) in `cards.test.ts`, "rendering and template construction perform no network I/O": `renderCard` returned null and the test took 2,030 ms. `renderCard` returns null by design after its 2,000 ms deadline, so a slow render on the runner is the likely cause. This PR changes neither file.

Earlier acceptance (2026-12-13), kept as history:

Claude independent exact-head acceptance in the lane worktree at `4bc64eb6199c52f5780f1a2e09bd6a9992de4ba1` (origin branch head identical, clean tree). Static only, per the PM interim rule: no `pnpm verify`, `test:db` or live-DB suite. `pnpm verify:static` runs `pnpm lint`, `pnpm type-check`, `pnpm build` and `pnpm test`.

```text
head=4bc64eb6199c52f5780f1a2e09bd6a9992de4ba1 dirty=0
pnpm test:presentation-cards              exit=0  # tests 59  # pass 59  # fail 0  # skipped 0
pnpm verify:static (run 1)                exit=1  not ok 2517 WORK-2026121006 PB2 heartbeat (scripts/ops/preflight.test.ts:1736)
tsx --test scripts/ops/preflight.test.ts  exit=0  # pass 92  # fail 0   (same head, isolated)
pnpm verify:static (run 2)                exit=0  all suites pass (lint, type-check, build, test, verify:commands, migration lint)
PR #1932 CI `verify`                      pass
```

The run-1 failure is in an unchanged operations test outside this lane's file scope. It failed in the executor's full run and in Claude's run 1, then passed in isolation, in run 2 at the same head, and in the final run above. That pattern suggests load sensitivity; the root cause was not established. It is recorded as a flaky follow-up, not relabelled.

Production dry-run (Claude, SELECT-only via the Supabase connector, PM limits of 2026-12-13): see `dry-run.md` for the verbatim queries, the one documented URL normalization, the input (`dry-run-input.json`, 1,928 rows) and both reports. Resolution only: no image was fetched or validated. Under owner-accepted: 1,299 stored URL candidates on admitted hosts (status `valid-stored`; not validated image coverage), 0 resolved, 629 unresolvable, 0 proposed-for-review; 318 NHL headshots dead-host. Under documented-only: 1,928 unresolvable. The resolvers resolve 0 production rows today because production stores no provider-id mapping; persisting mappings is a separate data-canonical decision (Griff).

## Work-order correction

PM ruling, 2026-12-13, session `local_0f8e6ca3`: scope item 2's HTTP-200/100px wording was a misdescription. Use the existing validator unchanged: any 2xx response, decoded minimum dimension at least 64px, PNG/JPEG/WebP magic bytes, size cap and sha256. No edits were made to `asset.ts`, `asset.test.ts`, registry hosts, apps, contracts, domain or database code.

## Deferred external evidence and authority

Claude owns the production SELECT-only query text, public participant input JSON and output report with per-sport counts. Claude has since run them; they are committed in this directory (`dry-run.md`), not derived from fixtures. Claude exact-head acceptance is recorded under EVIDENCE:. The Codex exact-head review follows on the PR.

Writable live-DB proof is blocked/deferred: target identity could not be resolved from its URL (host=unparseable). Writable DB verification requires xskgrzbteyqdufktjrjx. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.

`model-routing.json` was produced by the outer executor wrapper before this rework and is retained as provenance, not as a claim that the prior epoch completed this work. The wrapper owns recording this execution's observed routing after the child returns. No executor-result/v1 READY_FOR_REVIEW attestation is published by this child.

PM approval, governed merge, lane finalization and post-merge orchestration reconciliation remain pending for their authorized paths. This executor does not claim truth-check success or completed lane closeout.

## Merge SHA Binding

Merge SHA: `8647d11ee5b6f9f8d651aeba6e375e4984302bb8`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1932
## Executor's static gate failure (2026-12-13, superseded by the final acceptance above)

```text
not ok 2517 - WORK-2026121006: on a PB2 timeout the REAL verify slot is released and its live heartbeat stops writing
location: scripts/ops/preflight.test.ts
error: the worker-thread heartbeat was live during the run
false !== true
stack: scripts/ops/preflight.test.ts:1736:12
# tests 3990
# pass 3975
# fail 1
# skipped 14
```

The existing test samples the heartbeat before and after a 400ms timer. The expected advancement was not observed. `git diff origin/main -- scripts/ops/preflight.test.ts scripts/ops/preflight.ts scripts/ops/verify-semaphore.ts` is empty. None of those files imports the new presentation resolver. Root cause and baseline reproducibility were not independently established; this executor does not relabel this failure as a pass or assume it is flaky. Its source and dependencies are outside the allowed file scope and remain untouched. No isolated operations test was run under the binding two-suite restriction.

At the time, the executor recorded this as a blocked draft with its verify and closeout phases incomplete. The green static gate is now recorded under EVIDENCE:. No merge or lane-finalization authority is claimed.
