# PROOF: WORK-2026120201

MERGE_SHA: be355833fa2dcb7b836e121489d5be3e25b7df31

Issue: WORK-2026120201
Tier: T1
result: pass
Verified source SHA: 25b5fa16815d5abdd8d26ffececd8b8b1a697c98

## ASSERTIONS:

- [x] The Command Center is never reachable from the internet without passing the sign-in gate (`nextjs-deploy-wiring` test 16; site file in test 45).
- [x] Enabled: the edge script renders the gate env, allow-list and site, with credentials masked (test 45).
- [x] Disabled: the edge script removes the gate env, allow-list and site, and writes nothing (test 46).
- [x] A public edge without a running Command Center is refused (test 47).
- [x] Missing values, a bad hostname, or a bad or empty allow-list are refused (test 48).
- [x] The cookie secret is derived, is 32 bytes, and changes with NEXTAUTH_SECRET (test 49).
- [x] The gate uses only the dedicated Command Center OAuth client and refuses Smart Form's credentials; there is no fallback (test 50).
- [x] deploy.yml wires the dedicated secrets into the verify inventory and both edge writers (test 51).
- [x] Every deploy.yml run block is valid bash (test 52). Without cafbcaef7 it fails on both preflight steps.
- [x] Rollback fails, and leaves `.unit-talk-release` naming the previous release, when the Caddy reload fails; a successful reload records the target (test 53, added for the PM review on 7d54c2964; it fails against the 7d54c2964 rollback.sh).
- [x] A retry after an interrupted first public-edge deploy cannot manufacture an edge snapshot for the outgoing release. Absence is recorded as `<file>.<tag>.absent` and preserved, and a rollback to that tag removes the edge and does not select `command-center-public` (test 54, added for the Codex review on 7998bb849; it fails against the 7998bb849 deploy.yml).
- [x] The shared staging runtime is unaffected: test:db passes 9 of 9 against staging xskgrzbteyqdufktjrjx at this head.

## EVIDENCE:

```
$ pnpm exec tsx --test scripts/ci/nextjs-deploy-wiring.test.ts      # 25b5fa168
# tests 54
# pass 54
# fail 0
# skipped 0
```

```
$ pnpm test:db      # laptop WSL lane worktree, HEAD c02824840 (also 9/9 at cafbcaef7 and 93bc3d3af), staging xskgrzbteyqdufktjrjx
9 tests, 9 pass, 0 fail, 0 skipped
```

```
CI "Writable DB proof (staging only)", run 47106235412 job 144780167814, head cafbcaef7
[seed-staging] reset distribution_receipts: 2, distribution_outbox: 14, system_runs: 28
[seed-staging] upserted sports 9, cappers 1, market_families 6, selection_types 3, market_types 133
test:db: # tests 9 / # pass 9 / # fail 0
```

## Verification

| Command | Result |
|---|---|
| `pnpm verify` (WSL lane worktree, non-root, staging, at c02824840; 25b5fa168 changes only deploy.yml snapshot steps and the wiring test) | exit 1. **verify:static PASS**, every stage: 8520 tests, 8506 pass, 0 fail, 13 skipped. In test:live-db, test:db passed 9/9 and t1-proof:live passed 144/145. The one failure is `WORK-2026101401: repaired performance readers reconcile with exact live PostgREST counts` (`population membership changed while paging`) in `apps/api/src/t1-proof-utv2-1907-capper-attribution.test.ts`. That test and all the code it runs are byte-identical to origin/main. On clean origin/main 46f628f69, against the same staging, the same test also failed on the latest run (`population changed during proof`) after passing twice earlier. This is staging contention from concurrent lanes, not this diff. |
| `pnpm lint` | exit 0 at 25b5fa168 |
| `pnpm type-check` | exit 0 at 25b5fa168 |
| `pnpm exec tsx --test scripts/ci/nextjs-deploy-wiring.test.ts` | 54/54 pass at 25b5fa168. Test 53 fails against the 7d54c2964 rollback.sh, and test 54 fails against the 7998bb849 deploy.yml. |
| Every scripts/ci test that reads deploy.yml | at 25b5fa168: deploy-config-rollback 24/24, deploy-discord-commands 7/7, deploy-parked-mode 34/34, ops-p0-containment-workflow 21/21, workflow-production-credential-guard 37/37 |
| `pnpm test` (cloud checkout, root, at cafbcaef7) | 8037 pass, 2 fail. Both failures are root-only: `proof-check.test.ts` cannot make its TMPDIR unwritable for root. The file is outside this diff, and non-root verify:static above has 0 failures. |
| `pnpm test:db` | 9/9 pass against staging at c02824840 (laptop), and in CI job 144780167814 |
| `npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` | PASS, no rules matched |

Known gaps:
- CI "Writable DB proof (staging only)" has not concluded green on this head. On three attempts its test:db step passed, but each attempt failed in a different later live suite under staging load: Track Only `fetch failed`, a promotion-board statement timeout, and a WORK-2026101401 paging race. None of those paths are in this diff. See the PR comments.
- The live edge proof runs only after merge, when Griff sets `UNIT_TALK_COMMAND_CENTER_PUBLIC=true` and dispatches deploy.yml. It covers HTTPS, the unauthenticated `/picks` redirect to `/oauth2/start` (which the deploy itself enforces), operator sign-in, denial for an unlisted account, Smart Form still on its own client, and rollback.

## Merge SHA Binding

Merge SHA: `be355833fa2dcb7b836e121489d5be3e25b7df31`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1873
