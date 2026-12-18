# PROOF: WORK-2026121703

MERGE_SHA: 89a5fb933764ff70f1475bdd7fa4b8f5aa05b0f9

Issue: WORK-2026121703
Tier: T2
result: pass
Verified source commit: 5aa2c38829b1db6528367dac8b6e1d89f8e19512
Full test suite: run locally as part of `pnpm verify:static` in a copy without credentials (below); `pnpm verify` also runs in PR CI

## Summary

`apps/smart-form/lib/form-schema.ts` imports the stake rule from the new subpath `@unit-talk/contracts/submission` instead of the barrel. The barrel uses NodeNext `.js` specifiers and pulls `node:crypto` into the browser bundle, so `next build` failed and deploy run 50144662580 stopped in `build-nextjs (smart-form)`. A new test refuses any runtime import of the barrel in Smart Form's app code.

## ASSERTIONS:

- [x] Smart Form's production build exits 0 with this change, and fails on unchanged main.
- [x] With only webpack's `extensionAlias` added, the build still fails (`node:crypto`), so the alias alone is not a fix.
- [x] The new test fails on unchanged main, naming `/lib/form-schema.ts`, and passes with the change.
- [x] `@unit-talk/web` and `@unit-talk/command-center` still build.
- [x] `pnpm verify:static` passes on the lane commit.
- [ ] **Not proven here:** the deploy's own `build-nextjs` job, which runs in the Docker build on the next approved deploy.

## EVIDENCE:

**Builds.** In a clean copy of main `a66e4af72` from `git archive` under WSL Ubuntu: no `local.env`, pnpm 10.29.3, node 24.22.3. `NEXTAUTH_SECRET` is the public build placeholder from `deploy/production/Dockerfile.nextjs`, not a credential.

```text
$ pnpm --filter "@unit-talk/smart-form..." build                       # unchanged main
Failed to compile. Module not found: Can't resolve './distribution.js'
  (also ./dispatch-ledger.js, ./submission.js, ./smart-form.js, ./delivery-audience.js)
$ (extensionAlias only) pnpm --filter "@unit-talk/smart-form..." build
Failed to compile. UnhandledSchemeError: Reading from "node:crypto" ... packages/contracts/src/picks.ts
$ (this change) NEXTAUTH_SECRET=nextauth-build-only-placeholder-not-a-secret pnpm --filter "@unit-talk/smart-form..." build
Compiled successfully; Generating static pages (7/7); exit 0
$ NEXT_PUBLIC_SITE_URL=<stand-in https origin> pnpm --filter "@unit-talk/web..." build
exit 0
$ pnpm --filter "@unit-talk/command-center..." build
exit 0
```

**Guard test**, `apps/smart-form/test/form-schema.test.ts`, test `no runtime import of the @unit-talk/contracts barrel in app code`:

```text
unchanged main + new test: pass 74, fail 1
  AssertionError: runtime import of the @unit-talk/contracts barrel: /lib/form-schema.ts
this change:               pass 75, fail 0
```

**Full static run.** In a fresh `git clone` checked out at `5aa2c38829b1db6528367dac8b6e1d89f8e19512`, with `local.env` copied from `.env.example`, which holds no credentials:

```text
$ pnpm verify:static
exit 0   (db-client boundary, sync-check, alignment, automation coverage, env:check, lint,
          type-check, build, test, production post-migration, smart-form verify (250 pass, 0 fail),
          verify:commands)
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 8
Rules matched: operator-ui
```

The first `verify:static` attempt, with no `local.env` at all, stopped at `env:check` ("Missing env file: local.env"). That is why the copy from `.env.example` was used.

## Verification

Command: pnpm verify. It runs in this PR's CI on Linux. Locally, `pnpm verify:static` passed on commit 5aa2c38829b1db6528367dac8b6e1d89f8e19512, in a copy without real credentials.

## Merge SHA Binding

Merge SHA: `89a5fb933764ff70f1475bdd7fa4b8f5aa05b0f9`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1968
## Note added after merge (WORK-2026121801)

`pnpm type-check` and `pnpm test` ran as part of `pnpm verify:static`, recorded above. The `verify:static` script in `package.json` runs `pnpm type-check` and `pnpm test` among its steps (line 193 at merge commit 89a5fb933764ff70f1475bdd7fa4b8f5aa05b0f9). This note adds no new run; the lines above are unchanged.
