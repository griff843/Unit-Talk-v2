# PROOF: WORK-2026121519

MERGE_SHA: f93394e1e3e40a9671aa1e47e49ba44cef470422

Issue: WORK-2026121519
Tier: T3
Lane type: delivery-ui
Branch: claude/work-2026121519-card-test-deadline
Verified source SHA: 0f188328443e1a5e2bd01d28dceef7833bc4fb30 (later commits touch only this proof directory and the lane manifest)
result: pass

## Summary

One test, `rendering and template construction perform no network I/O`, now passes `deadlineMs: 30_000` to `renderCard`. The default is 2,000 ms and the test really rasterizes every fixture, so a slow CI runner could pass the limit and get `null`. It failed this way on `main` at 2,030 ms (job 152676703328) and 2,040 ms (job 152820313712). No product code changed.

## ASSERTIONS:

- [x] AC1: `packages/presentation-cards/src/render.ts` is not in the diff, so the production default stays 2,000 ms.
- [x] AC2: the test still replaces `fetch` with one that throws. With a `fetch` call temporarily added inside `renderCard`, this test fails.
- [x] AC3: with the default limit temporarily forced to 1 ms, this test fails without the change and passes with it.
- [x] At the normal limit, all 29 tests in the file pass, before and after the change.
- [x] `pnpm verify:static` exits 0 on the source SHA.

## EVIDENCE:

Each temporary edit to `render.ts` was restored afterwards; `git diff --quiet -- packages/presentation-cards/src/render.ts` then passed.

```text
$ npx tsx --test packages/presentation-cards/src/cards.test.ts
without the change, default 2000 ms   exit 0   pass 29   fail 0
without the change, forced to 1 ms    exit 1   pass 28   fail 1   not ok 15 - rendering and template construction perform no network I/O
with the change, default 2000 ms      exit 0   pass 29   fail 0
with the change, forced to 1 ms       exit 0   pass 29   fail 0
with the change, fetch in renderCard  exit 1   pass 27   fail 2   not ok 15 - rendering and template construction perform no network I/O
                                                                  not ok 21 - render cache canonical key, policy separation and LRU byte cap
$ npx eslint packages/presentation-cards/src/cards.test.ts
exit 0
```

## Verification

Run in the lane worktree on the source SHA. Test counts are summed over every suite in the `verify:static` log.

```text
pnpm verify:static   exit 0 (part of pnpm verify; pass 9043, fail 0, skipped 17)
pnpm test:live-db    not run locally; live-DB suites run only in CI
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: (none)
```

## Runtime Verification

No runtime surface. Only one test file changed. SHA 0f188328443e1a5e2bd01d28dceef7833bc4fb30.

No screenshots: nothing a user sees changed.

## Merge SHA Binding

Merge SHA: `f93394e1e3e40a9671aa1e47e49ba44cef470422`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1939
