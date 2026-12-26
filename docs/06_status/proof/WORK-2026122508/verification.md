# PROOF: WORK-2026122508

MERGE_SHA: af56d0637de258ecfca0a317b240e0de03477835

Issue: WORK-2026122508
Tier: T2
Verified source commit: 31722e3d5c3acd72cec04797f3e4204a852b294a
result: pass
Scope: the ingestor's reading of team ids from the feed. Clippers games already stored are linked only when they are collected again.

## ASSERTIONS:

- [x] The feed's Clippers id is read as our catalog's id, for the team and for its players (ingestor.test.ts, "the feed's Clippers id becomes our catalog's id for the team and its players, and other ids stay as sent").
- [x] Every other id is kept as sent, and nothing is matched by name (same test).
- [ ] After a deploy, a real Clippers game links both teams. Not shown yet.

## EVIDENCE:

```
CI run 51881858909 on 31722e3d5c3acd72cec04797f3e4204a852b294a: verify, pr-static and all four disposable database jobs passed
pr-static log totals: 10774 tests, 10754 pass, 0 fail, 19 skipped, 1 todo
apps/ingestor/src/ingestor.test.ts: 130 tests, 130 pass, 0 fail
eslint on the changed files: 0 errors
```

Deliberate breaks, each run on the same 130 tests:

```
the team's id is not translated      pass 129  fail 1
the players' id is not translated    pass 129  fail 1
every id becomes the Clippers' id    pass 126  fail 4
```

## Verification

- pr-static in CI runs the `pnpm verify` static chain: pnpm lint, pnpm type-check, pnpm build and pnpm test. It passed on the verified commit.
- `scripts/ci/r-level-check.ts --base origin/main` gives Verdict: PASS. Rule matched: ingestor-provider.
- The ingestor tests, eslint and the deliberate breaks were run in a cloud container on the verified commit.

Not run: `pnpm test:db` against staging, any SGO request, and any deployment.

## Merge SHA Binding

Merge SHA: `af56d0637de258ecfca0a317b240e0de03477835`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2053
