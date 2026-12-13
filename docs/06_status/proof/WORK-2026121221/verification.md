# PROOF: WORK-2026121221

Issue: WORK-2026121221
Tier: T2
Implementation SHA: 9ef618952f5dc5b8c89ff8d295087d18564cad2c
MERGE_SHA: pending merge
result: blocked_static_gate_failed

## Verification

The binding PM interim rule authorizes only `pnpm verify:static` and `pnpm test:presentation-cards` as local verification suites. No `pnpm verify`, `pnpm test:db`, live-DB suite, database client command or production query was run by this executor. `pnpm type-check`, build and `pnpm test` are internal stages of `pnpm verify:static`, not separately invoked suites. The two new tests were run through the existing presentation glob; both use node:test and are directly runnable with tsx.

- `pnpm test:presentation-cards` on final implementation: PASS, 59 tests, 59 passed, 0 failed/skipped/cancelled. Thirteen tests added to the existing 46.
- `pnpm verify:static` on final implementation: FAIL, exit 1 in the unchanged operations heartbeat test described below. Lint, `pnpm type-check` and build passed. The internal `pnpm test` failed in `test:ops`: 3,990 tests, 3,975 passed, 1 failed and 14 skipped. Subsequent static stages did not run.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: PASS at implementation SHA; 11 changed files, no matching rules, no additional R-level artifacts required. Repeated on final evidence commit before draft publication.
- `git diff --check`: PASS.

An earlier presentation run passed 58/59: the pre-existing source scanner matched environment-access text in a new test title. Renaming that title fixed it without changing runtime behavior. An earlier static run passed lint/type-check/build, then was deliberately terminated with exit 143 during tests when schema inspection identified that MMA fighters are stored as `player`; it is superseded by the final full static run. No terminated run is counted as a passing gate.

## Assertions and evidence

- Dead NHL host is absent; current NHL headshot URL derives only from a stored NHL player ID.
- Admitted stored URLs retain the original string, including query text.
- An explicit art participant id mismatch refuses before stored/resolved URL admission. Existing usableArt also refuses an asset for a different card participant id.
- ESPN NCAAF/WNBA team logos and NFL/WNBA/MMA headshots use stored ESPN IDs. MMA accepts canonical `player` rows as well as explicit `fighter` projections. No name/selection search occurs.
- Name-only candidates produce `proposed-for-review`, with no URL; coverage reports list them with their candidate details.
- Missing/invalid policies throw before resolution/reporting; documented-only produces no owner-accepted stored or resolved URLs.
- Existing fetchAndCacheArt accepts the integration fixture with status 201 and records sha256. Invalid bytes or 404 in a fresh cache return null; constructing the card then exactly equals the designed no-art card.
- Coverage counts all statuses, dead-host absence and sport/type groups without input mutation. JSON parser rejects malformed input; local CLI rejects missing/invalid/duplicate/unknown flags and writes the expected report for synthetic rows.
- Existing package source scan and new runtime-source scan prove absence of ambient environment access.

## Work-order correction

PM ruling, 2026-12-13, session `local_0f8e6ca3`: scope item 2's HTTP-200/100px wording was a misdescription. Use the existing validator unchanged: any 2xx response, decoded minimum dimension at least 64px, PNG/JPEG/WebP magic bytes, size cap and sha256. No edits were made to `asset.ts`, `asset.test.ts`, registry hosts, apps, contracts, domain or database code.

## Deferred external evidence and authority

Claude owns the production SELECT-only query text, public participant input JSON and output report with per-sport counts. These are pending and have not been fabricated from fixtures. Claude exact-head acceptance and subsequent Codex exact-head review are pending.

Writable live-DB proof is blocked/deferred: target identity could not be resolved from its URL (host=unparseable). Writable DB verification requires xskgrzbteyqdufktjrjx. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.

`model-routing.json` was produced by the outer executor wrapper before this rework and is retained as provenance, not as a claim that the prior epoch completed this work. The wrapper owns recording this execution's observed routing after the child returns. No executor-result/v1 READY_FOR_REVIEW attestation is published by this child.

PM approval, governed merge, lane finalization and post-merge orchestration reconciliation remain pending for their authorized paths. This executor does not claim truth-check success or completed lane closeout.

## Merge SHA Binding

Merge SHA: pending merge
PR: blocked draft to be opened after evidence commit; see branch codex/work-2026121221-art-resolvers

## Static gate failure: outside this lane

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

This is a blocked draft, not a verified review candidate. The final green static gate and verify/closeout executor phases remain incomplete. No merge or lane-finalization authority is claimed.
