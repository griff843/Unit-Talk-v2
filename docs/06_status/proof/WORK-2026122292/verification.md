# PROOF: WORK-2026122292

MERGE_SHA: pending merge

Issue: WORK-2026122292
Tier: T1
Verified source commit: 0fdc62149923bca5baada9d399f5f2d03333a618
result: local checks pass; CI database jobs pending

## ASSERTIONS:

- [x] S01: suppress returns 200 for no target and all three targets, with one history row and the two expected audits. Lifecycle, mode, outbox and receipts are unchanged. Status is `not_eligible`; see Limits.
- [x] S02: the constraint accepts every code action, null and both older words, and rejects an unknown word.
- [x] S03: force promote and unchanged scoring behave as before.
- [x] S04: a rejected history row restores the full pick, qualified or not. Only the trigger-set `updated_at` is excluded.
- [x] S05: a change before the update is a conflict that writes nothing. A change after it is never undone. A failed undo names both failures.
- [x] S06: up, down, up gives the same schema. Down refuses with a suppress row and changes nothing.
- [x] S07: of 3651 schema entries compared, only this constraint differs. The four earlier history rows on the upgraded database are byte-identical.
- [x] S08: every negative control failed the expected tests. The restored code passed 17 of 17.
- [ ] S09: static checks, migration gates and R-level pass. Both CI database jobs are pending. `test:db` and `supabase:types` are blocked locally; see Limits.
- [x] S10: one failure audit with the right outcome, no success audit, and the original error is kept even if that audit fails.
- [x] S11: a lost reply after a saved row is one success. A failed lookup, delayed commit or lost update reply leaves the pick alone and reports unknown.
- [x] Condition 1: ordinary scoring returns a conflict, writes nothing and keeps the intervening change, for promotion, metadata, approval and status changes.
- [ ] Condition 2: production constraint comparison. Not done; it belongs to the release approval.

## EVIDENCE:

Local disposable databases (PostgreSQL 17.12, PostgREST 14.1, synthetic data):

```
t1-proof-utv2-1954-promotion-replay.test.ts   fresh 17/17   upgraded 17/17   0 skipped
database-smoke.test.ts                        fresh 9/9
```

Negative controls, each with one protection removed:

```
no migration          S01, S02 and S11 (two) fail      4 failed
old undo              S04 and S10 fail                 2 failed
no failure audit      S04/S10, S10, S05, S11 fail      7 failed
no lookup             both S11 history cases fail      2 failed
no version guard      S05 and condition 1 fail         2 failed
no undo guard         S05 fails                        1 failed
restored              17 passed, 0 failed
```

CI disposable databases (fresh and upgrade): pending on the pushed head. S09 stays open until both are green.

## Verification

On the verified source commit, Node v22.24.0:

- `pnpm verify`: the static phase passed. 9947 tests, 9927 passed, 0 failed, 19 skipped, 1 todo. The command exited 1 because the staging guard refused loopback before any database access.
- Migration lint, version check, receipt validator and reversibility gate: passed.
- `r-level-check`: Verdict PASS, rule matched `promotion-scoring`.

Limits:

- S01 wording: the order says "suppressed status". The product records an operator suppress as `not_eligible`; `suppressed` means a score below threshold. An existing test (`submission-service.test.ts`, generic suppression override) already asserts `not_eligible`. The tests here assert that value, and the domain code is unchanged.
- The guard starts at the repository's own read. A promotion or metadata change that lands earlier, between the scoring code's first read and that read, is caught only when it changes approval. Closing this fully needs the read version passed through `repositories.ts`, which is outside this scope.
- The pick update and history insert are still two writes. A crash between them can leave a pick without its history row.
- `pnpm supabase:types` was not run. It prefers an access token that reaches the hosted project, and its local mode needs Docker, which is not available here. The schema comparison shows only a CHECK constraint changed, and generated types do not contain CHECK constraints.
- `pnpm test:db` is BLOCKED locally by the staging guard. `database-smoke.test.ts` was run directly on the local disposable database instead: 9 of 9.
- The live production constraint was not read. Condition 2 requires that comparison before any separately approved apply. The migration also refuses to run if the constraint is not the baseline one.
- Pull requests do not touch staging, but a merge to `main` runs the staging proof job, which includes this test file. Staging needs this migration before or with the merge, or that job fails.

No staging, production or Discord access.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2014
