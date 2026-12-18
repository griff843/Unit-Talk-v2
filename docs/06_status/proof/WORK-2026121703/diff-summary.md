# Diff summary: WORK-2026121703

| File | Change |
|---|---|
| `packages/contracts/package.json` | Adds the subpath export `"./submission": "./src/submission.ts"`. `"."` is unchanged. `submission.ts` has no imports. |
| `apps/smart-form/lib/form-schema.ts` | Imports `isValidPickUnits`, `PICK_UNITS_MAX`, `PICK_UNITS_MIN`, `PICK_UNITS_RULE` and `PICK_UNITS_STEP` from `@unit-talk/contracts/submission` instead of the barrel. Nothing else changes. |
| `apps/smart-form/test/form-schema.test.ts` | A new test, `no runtime import of the @unit-talk/contracts barrel in app code` (describe block `next build can bundle what the app imports at runtime`). It scans `app/`, `lib/`, `components/` and `auth.ts`, and fails on any non-type import of the barrel. |
| `.ops/work/WORK-2026121703.md` | The order. |

No change to the stake rule, the API, `/pick`, the web app, Command Center, the deploy workflow or any setting. No deploy and no workflow run.

## SHA Binding

Merge SHA: 89a5fb933764ff70f1475bdd7fa4b8f5aa05b0f9
Verified source commit: 5aa2c38829b1db6528367dac8b6e1d89f8e19512
