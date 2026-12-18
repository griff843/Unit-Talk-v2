# PROOF: WORK-2026121119

MERGE_SHA: 525e6474d5b3e49a652100b58782e6c89f094b70

Issue: WORK-2026121119
Tier: T1
result: pass
Verified source commit: 9906d0007e49d42ab2cbc844e0249966b0c6264c
Hosted staging: NOT RUN (runs on `main` after the merge)

## ASSERTIONS:

- [x] Every SGO page, retry, repoll, key check and usage read is charged to a stored budget before it is sent. A failed ledger read or write sends nothing.
- [x] Missing or invalid limits, unset leagues, no database, no alert webhook, or a headroom not below the stop fraction refuses startup with no SGO request.
- [x] Unreadable or empty account usage is never zero. Two in a row is a recorded stop that alerts once, survives a restart and clears only with its own id.
- [x] A 429 is not retried and blocks every request for its wait, across a restart. Budget refusals and 429s do not quarantine SGO.
- [x] **On a real database:** two first starts and two takeovers of an expired lease each give exactly one holder, and the count and a stop survive a restart.
- [x] No stop or exit path drops a history partition, including SIGTERM to a real child process.
- [ ] **Not proven:** hosted staging, SGO's live usage field names, and that the ops webhook reaches a person.

## EVIDENCE:

### Real database: CI's temporary database

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49670276291, job "Fresh install + live suites", on 9906d0007e49d42ab2cbc844e0249966b0c6264c. Lines from the uploaded log of `apps/ingestor/src/sgo-usage-budget.test.ts`:

```text
ok 58 - the real-database proof skips without reading any credential, and refuses production
ok 59 - real database: one lock holder, a count and a stop that survive a restart
# tests 59
# pass 59
# fail 0
# skipped 0
```

- The two contenders use separate database clients, and both writes are held until both are in flight.
- **Negative control, in the same test:** without the revision filter, both contenders win. So the race check fails if the store loses that filter.
- The test sends every request to a row key unique to the run and refuses any request that still names the ingestor's own row. It deletes its rows and checks that none are left.
- The same test also passed in the "Upgrade from production schema + live suites" job of that run: 59 tests, 59 pass, 0 fail, 0 skipped.

### Checks that ran where

| Where | What |
|---|---|
| Local, no database | `verify:static` stages below. The real-database test skips there |
| Local, fake database | The real-database test's own logic: it passes; it fails without the revision filter; a forced failure leaves no rows; a production address is refused. Not database proof |
| CI temporary database | The real-database test, above |
| Hosted staging | **Nothing yet.** The same test runs there on `main` after the merge |
| Production | Nothing, by design |

### Controls broken on purpose

40 of 40 controls, each broken one at a time, failed a named test. That run was on the same product code, before the real-database test was added. It was not repeated, because only test and CI setup files changed after it.

### Independent review

The aos-workforce session cleared the product patch (sha256 `da9ea3746807db2e1ca3c065aabfffa4725610dc9ed6b21c23fa7065a1f4bda7`) and then the real-database test, with no required fixes left.

## Verification

`pnpm verify:static` was run stage by stage on the content of 9906d0007e49d42ab2cbc844e0249966b0c6264c, not as one passing command. This worktree holds live credentials, so the tests ran in a copy without them, checked to be the same git tree (`64d9c8f9837400316879b9f57f6d50513eb9326e`).

```text
exit 0 | pnpm ci:db-client-boundary
exit 0 | pnpm ops:sync-check
exit 0 | pnpm ops:system-alignment-check
exit 0 | pnpm ops:automation-coverage-check
exit 0 | pnpm env:check
exit 0 | pnpm lint
exit 0 | pnpm type-check
exit 0 | pnpm build
exit 0 | pnpm verify:commands
exit 1 | pnpm test    (tests 8604, pass 8585, fail 1, skipped 17)
exit 0 | pnpm test:production-post-migration
exit 0 | pnpm --filter @unit-talk/smart-form verify
```

The one failure was `WORK-2026121006: on a PB2 timeout the REAL verify slot is released and its live heartbeat stops writing`, in `scripts/ops/preflight.test.ts`. This change does not touch it. `pnpm test` stops at the first failing command, so that command and everything after it were run again, with no code change:

```text
exit 0 | pnpm test:ops                (tests 4090, pass 4076, fail 0, skipped 14)
exit 0 | pnpm test:t1-proof:local     (tests 177, pass 177, fail 0, skipped 0)
exit 0 | warehouse retention tests    (tests 8, pass 7, fail 0, skipped 1)
exit 0 | pnpm test:presentation-cards (tests 59, pass 59, fail 0, skipped 0)
```

Lint, env:check and the three `ops:` checks ran before the two approved gate lines were added to this worktree. The gate's own tests and the rest ran with them.

| Command | Result |
|---|---|
| `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` | Verdict: PASS |
| `pnpm verify` | Runs in PR CI. Only the static stages above were run locally |
| `pnpm test:db` | Runs in PR CI on the temporary database. Not run locally |

## Known limits

- An SGO stop also pauses the Odds API fetch and automatic grading. Accepted by the PM for an SGO-only trial. They must be separated before a second provider goes live.
- The stop alert is sent once. The backup is weak: the scheduled monitor ran 40 times between 2026-11-27 and 2026-12-15, with gaps up to 26 hours.
- The race test holds both writes until both are in flight. It cannot force them to overlap inside Postgres. The revision filter refuses the second write either way.

## Merge SHA Binding

Merge SHA: `525e6474d5b3e49a652100b58782e6c89f094b70`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1940
