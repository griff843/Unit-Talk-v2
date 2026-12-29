# PROOF: WORK-2026122717

MERGE_SHA: 2ab1f919618f08e11abde7a782307d3a02f63eb0

Issue: WORK-2026122717
Tier: T2
result: pass

Verified source 9315c19545fe15a5fa29017db1b848c5f053ffa1 against main 808ee26887372d45dc14c8a6533b3f6b80989611. [PR #2064](https://github.com/griff843/Unit-Talk-v2/pull/2064). The sync with main changed nothing under apps/smart-form, so all six Smart Form files are byte-identical to 6f7982deb00d3f3becec467512d6e796f150a6f3.

## ASSERTIONS:

- [x] A submit that the form stops shows "Pick not submitted" and names every stopped field, in page order. Unit test and browser tests.
- [x] The page moves to the first of those fields and puts the focus on it. Browser tests on phone and desktop sizes.
- [x] A missing conviction reads "Choose a conviction from 1 to 10". Browser test.
- [x] Units, the chosen side and the delivery choice stay after a stopped submit. Browser tests.
- [x] Nothing is sent before the pick is corrected, and the corrected pick is sent once, also when Submit is tapped twice. Browser tests.
- [ ] **After deploy:** a stopped submit on the live form shows the message. Not checked, and not claimed.

This is a likely cause of the pick reported as submitted on 2026-12-27 with no save request found. It is not proven.

## EVIDENCE:

On the verified source, 2026-12-29 ET:

```text
test/form-utils.test.ts            63 tests, 63 pass, 0 fail
apps/smart-form tsc --noEmit       exit 0
eslint on the changed files        exit 0, 0 errors (ignored files only warn)
R-level verdict: PASS (rules matched: operator-ui)
```

Earlier, on 6f7982deb00d3f3becec467512d6e796f150a6f3, with the same Smart Form files:

```text
pnpm type-check                    exit 0
pnpm lint                          exit 0
Smart Form unit tests              191 pass, 0 fail
Smart Form browser fixture tests   43 pass, 0 fail (stubbed API, no live save)
next lint                          fails: unsupported ESLint options, a tooling mismatch
```

## Verification

- `pnpm exec tsx --test test/form-utils.test.ts` in apps/smart-form passed.
- `pnpm exec tsc --noEmit` in apps/smart-form passed.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` passed.
- `pnpm type-check` and `pnpm lint` passed on 6f7982deb. They were not repeated locally after the sync.
- `pnpm test` and `pnpm verify` were not run in full on this PC. CI runs `verify` on the PR head.

Not done: the browser tests were not repeated after the sync, no staging run, no live submit, no deployed page.

## Merge SHA Binding

Merge SHA: `2ab1f919618f08e11abde7a782307d3a02f63eb0`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2064
