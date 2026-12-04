# PROOF: WORK-2026120201

MERGE_SHA: pending merge

Issue: WORK-2026120201
Tier: T1
result: pass
Verified source SHA: cafbcaef7ffcf407d5f054900540d48460ef0f6c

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
- [x] The shared staging runtime is unaffected: test:db passes 9 of 9 against staging xskgrzbteyqdufktjrjx at this head.

## EVIDENCE:

```
$ pnpm exec tsx --test scripts/ci/nextjs-deploy-wiring.test.ts      # cafbcaef7
# tests 52
# pass 52
# fail 0
# skipped 0
```

```
$ pnpm test:db      # laptop WSL lane worktree, HEAD cafbcaef7, staging xskgrzbteyqdufktjrjx
9 tests, 9 pass, 0 fail, 0 skipped
```

```
CI "Writable DB proof (staging only)", run 47106235412 job 144780167814, head cafbcaef7
[seed-staging] reset distribution_receipts: 2, distribution_outbox: 14, system_runs: 28
[seed-staging] upserted sports 9, cappers 1, market_families 6, selection_types 3, market_types 133
test:db: # tests 9 / # pass 9 / # fail 0
```

## Verification

| Command | Result at cafbcaef7 |
|---|---|
| `pnpm verify` (WSL lane worktree, non-root, staging, at 93bc3d3af) | exit 1. **verify:static PASS**, every stage: 8519 tests, 8505 pass, 0 fail, 13 skipped. In test:live-db, test:db passed 9/9 and t1-proof:live passed 144/145; the one failure is `WORK-2026101401: repaired performance readers reconcile with exact live PostgREST counts` (`population membership changed while paging`) in `apps/api/src/t1-proof-utv2-1907-capper-attribution.test.ts`. It also failed on a rerun. That test and the code it runs are byte-identical to origin/main (`git diff 46f628f69..93bc3d3af -- apps packages` is empty), and on clean origin/main 46f628f69 against the same staging it passed 5/5 twice. Environmental: it is concurrent staging writes from other lanes' CI. |
| `pnpm lint` | exit 0 |
| `pnpm type-check` | exit 0 |
| `pnpm exec tsx --test scripts/ci/nextjs-deploy-wiring.test.ts` | 52/52 pass |
| `pnpm test` (cloud checkout, root) | 8037 pass, 2 fail, 12 skipped, 1 todo. Both failures are in `scripts/ops/proof-check.test.ts`, which is outside this diff, and are root-only: the fixture asserts that mktemp cannot write to a read-only TMPDIR, but root can. PB2 (`pnpm test`) passed in the non-root WSL lane checkout at lane start. |
| `pnpm test:db` | 9/9 pass against staging (laptop, and the CI job above) |
| `npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` | PASS, no rules matched |

Known gaps:
- CI "Writable DB proof (staging only)" has not concluded green on this head. On three attempts its test:db step passed, but each attempt failed in a different later live suite under staging load: Track Only `fetch failed`, a promotion-board statement timeout, and a WORK-2026101401 paging race. None of those paths are in this diff. See the PR comments.
- The live edge proof runs only after merge, when Griff sets `UNIT_TALK_COMMAND_CENTER_PUBLIC=true` and dispatches deploy.yml. It covers HTTPS, the unauthenticated `/picks` redirect to `/oauth2/start` (which the deploy itself enforces), operator sign-in, denial for an unlisted account, Smart Form still on its own client, and rollback.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1873
