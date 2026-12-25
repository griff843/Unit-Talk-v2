# PROOF: WORK-2026122409

MERGE_SHA: 50731a4b8f0dda2d9bf8c1bea3a9445bb0aace64

Issue: WORK-2026122409
Tier: T2
Verified source commit: b38c877906b8c6860ed12b433a7bfbf3e0c13388
Full CI run commit: b6d2aa3dfef6e74f212524eb9024289c489c082c
result: pass
Scope: dependency versions only. No application code changes. The two commits between those two add only generated lane records and placeholder proof files, so the dependency files are identical.

## ASSERTIONS:

- [x] AC1: the production audit reports 0 critical and no next or sharp advisory.
- [x] AC2: frozen install, type-check and build pass.
- [x] AC3: next build passes on 15.5.31 for the website, Smart Form and Command Center.
- [x] AC4: the full test suite, the Smart Form and Command Center suites and the presentation-cards tests pass.
- [x] AC5: all seven Docker images build, with the limit stated under Verification.

## EVIDENCE:

```
pnpm audit --prod: critical 0, high 10, moderate 9, low 1; next and sharp advisories: 0
presentation-cards: 124 tests, 124 pass, 0 fail
smart-form: 250 tests, 250 pass, 0 fail
sharp 0.35.6 encoded a PNG inside the built api and worker images
website image: GET / returned 200
```

## Verification

On the full CI run commit, in CI run 51717091502:

- pr-static runs the pnpm verify static chain (pnpm lint, pnpm type-check, pnpm build, pnpm test) and the Command Center tests: passed. Its log totals 10743 tests, 10723 passed, 0 failed, 19 skipped, 1 todo.
- All four disposable database jobs and the verify check: passed.

In a cloud container, Node v22.24.0, on commits with the same dependency files:

- pnpm install --frozen-lockfile, pnpm type-check and pnpm lint: passed.
- scripts/ci/r-level-check.ts --base origin/main: Verdict PASS.
- api, worker, ingestor and discord-bot images: built from the root Dockerfile on a node:22-alpine base with the container's proxy certificate added.
- website, Smart Form and Command Center images: built with the apk add step replaced by a no-op, because the container's network blocks the Alpine package host. That step is therefore untested here. This lane does not change it.
- The Smart Form and Command Center images were not seen serving a page. Each stopped at its own startup check for missing settings, as designed.

Not run: pnpm test:db against staging, and any deployment. The ten remaining high advisories are in other packages and out of scope.

## Merge SHA Binding

Merge SHA: `50731a4b8f0dda2d9bf8c1bea3a9445bb0aace64`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2025
