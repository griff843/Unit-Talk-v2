# Diff summary: WORK-2026121546

A migration lane with a `WORK-` id can now close after its merge.

| File | Change |
|---|---|
| `scripts/ops/proof-schema.ts` | One word: the post-merge receipt check accepts `WORK-` ids, as the pre-merge check already does. |
| `scripts/ops/proof-schema.test.ts` | One new test, and the test repository helper takes an id. |
| `.ops/work/WORK-2026121546.md` | The work order. |

**What stays the same:** everything the check does after the id is accepted. Its known limit, older than this change, is described in `verification.md`.

## SHA Binding

Merge SHA: 5582ecf027af0bb0cc0ba97281380a299a759387
PR: https://github.com/griff843/Unit-Talk-v2/pull/1947
Verified source SHA: 7f8b54c3d2e6c9f447f5fd1026c38c0d2b8c94b2
