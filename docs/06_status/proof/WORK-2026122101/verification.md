# PROOF: WORK-2026122101

MERGE_SHA: f9db6fc0d303b6d77d0d59c2e353a6ccecfbe4d6

Issue: WORK-2026122101
Tier: T1
result: blocked

## ASSERTIONS:

- [x] B01, B11. Direct isolated Python children pass via tsx with a network and subprocess guard. The wrapper checks names, counts and exit status. The normal test:ops gate ran every group once. Removing the single inserted token recovers main's package.json byte for byte. No tests removed.
- [x] B02, B03. Discovery and boundary cases cover independent scans, other revisions, unknown senders and stale or partial responses. A reads facts with only the two general files and refuses inventory changes during the read.
- [x] B04. Binding covers exact bytes, window, ID, requested scope, state progression, invalidation, replay and revocation. A owns signature verification. The integration test substitutes positive signature checks. The separate A suite uses synthetic keys and stubbed image provenance.
- [x] B05, B06. Every source and counter rejects all nine faults below. Typed events exercise existing sessions, denials, failures, retries and reclaims. Discontinuity, resets, missing switches and outstanding work withhold evidence.
- [x] B07, B08. Synthetic issuer labels do not establish independent sources. Queue and delayed work use a combined outstanding flag. Isolation, lease expiry, observer gaps, age 5 versus 6, main 60 versus 61, rolling 3150 versus 3151 and cold 2100 versus 2101 seconds exercised with synthetic time.
- [x] B09, B10. A deploy, advance, rollback from an unhealthy split, restoration after missing, failed, stale or previous-instance probes and a one-second gap without a running container, interruption, reconciliation and revocation exercised in temporary directories. Untrusted paths and mixed inventory refused. Old general files remain readable for five seconds without withdrawal. A reads smoke once without retry. Real publication and replacement timing remain blocked pending a separate A review.
- [x] B12. Runbook includes source map, scope, timings, failure behavior and offline reproduction.
- [ ] Live sources, continuous telemetry, credential and policy provisioning, atomic publication, real smoke and separate installation and observation reviews remain outside this work. No live silence or release claim.

## EVIDENCE:

Source 6d52a00e536f93a15f025545f7c1085b490b6802. See evidence.json for every named case and the source hashes.
The following output is from the collector, A regression, R-level and local database guard checks.

```text
> @unit-talk/v2@0.1.0 lint <isolated-worktree>
> @unit-talk/v2@0.1.0 type-check <isolated-worktree>
> @unit-talk/v2@0.1.0 build <isolated-worktree>
> @unit-talk/v2@0.1.0 test <isolated-worktree>
> @unit-talk/v2@0.1.0 test:ops <isolated-worktree>
> @unit-talk/v2@0.1.0 test:live-db <isolated-worktree>
# matrix: 243 named cases passed
# discovery: 31 named cases passed
# faults: 105 named cases passed
# integration: 39 named cases passed
# boundaries: 54 named cases passed
1..5
# tests 5
# suites 0
# pass 5
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 13196.498799
1..61
# tests 61
# suites 0
# pass 61
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 13403.51766
Verdict: PASS
Changed files: 12
Rules matched: (none) — no R-level artifacts required for this diff
[assert-staging] host=127.0.0.1 ref=unidentified expected=<staging-ref>
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=127.0.0.1). Writable DB verification requires <staging-ref>. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.
 ELIFECYCLE  Command failed with exit code 1.
 ELIFECYCLE  Command failed with exit code 1.
```

### Per-cell negative results

Each row covers missing, stale, null, boolean, negative, text, positive, hidden event and incomplete measurements.

| Source | Measurement | Result |
|---|---|---|
| off-host | gateway | 9/9 refused |
| off-host | rest | 9/9 refused |
| off-host | webhook | 9/9 refused |
| off-host | proxy | 9/9 refused |
| off-host | blocked | 9/9 refused |
| off-host | enqueue | 9/9 refused |
| off-host | retry | 9/9 refused |
| off-host | claim | 9/9 refused |
| off-host | send | 9/9 refused |
| host | gateway | 9/9 refused |
| host | rest | 9/9 refused |
| host | webhook | 9/9 refused |
| host | proxy | 9/9 refused |
| host | blocked | 9/9 refused |
| host | enqueue | 9/9 refused |
| host | retry | 9/9 refused |
| host | claim | 9/9 refused |
| host | send | 9/9 refused |
| containers | gateway | 9/9 refused |
| containers | rest | 9/9 refused |
| containers | webhook | 9/9 refused |
| containers | proxy | 9/9 refused |
| containers | blocked | 9/9 refused |
| containers | enqueue | 9/9 refused |
| containers | retry | 9/9 refused |
| containers | claim | 9/9 refused |
| containers | send | 9/9 refused |

## Verification

- PASS - pnpm exec tsx --test scripts/ci/cc-collector.test.ts (472 scenarios) and pnpm exec tsx --test scripts/ci/cc-discord-off.test.ts (61 tests).
- PASS - pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD and git diff --check origin/main...HEAD.
- Local pnpm verify passed its static steps, including lint, type-check, build, test and test:ops. Static TAP totals were 9,911 passed, 0 failed and 19 skipped (database and Windows-only cases). Both pnpm verify and pnpm test:db then refused the loopback containment placeholder before writable tests. Hosted PR jobs use disposable databases. Staging remains due at a separately approved merge.
- [Routing reconciliation](https://github.com/griff843/Unit-Talk-v2/pull/1993#issuecomment-7905654898) approved at cdac4b0ab1dbb890b4d9974627b642a4e3b94a24. Original declaration was codex-sol-medium (gpt-6.1-sol / medium). Codex Desktop reported gpt-6.3-astra / medium, recorded as an unverified external observation. A separate T1 verdict is still required.
- Order SHA-256 18ab62cd702418e6d91e6ba6dfbee085dca2bac01116a47a189ab4ffd43c1d21. Original approved scratch hash ded55ae43eda8982ff559ca378e6cae15c2765d5b5cce17ef87e31fcc73e55f0. Only base, authority, queue status and final line ending changed. The seven paths and criteria are unchanged.
- No external integration or host commands in the collector. No release, alert, delivery or hold changes.

### Counts and remaining checks

- [Main verify job](https://github.com/griff843/Unit-Talk-v2/actions/runs/50741704668/job/156578315205) at c367ae339 recorded test:ops totals of 4,290 + 19 = 4,309. Local final totals were 4,295 + 19 = 4,314, including 14 skips in each run and zero failures. The five additional tests wrap 472 scenarios. Script tokens increased from 168 to 169 and test paths from 162 to 163.
- Claude PM reviewed 6d52a00e5 and proof 5b2855d0c. Four refusals lack dedicated cases. These cover a missing container during reconciliation, malformed running state, a future instance start and the target appearing between consumption and activation.
- Record exact head, hosted results and final independent review in the PR receipt to avoid self-referencing the proof commit. No approval is implied.

## Merge SHA Binding

Merge SHA: `f9db6fc0d303b6d77d0d59c2e353a6ccecfbe4d6`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1993
