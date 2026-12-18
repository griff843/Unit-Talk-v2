# Diff summary: WORK-2026121580

Code commit `cdab973b6e2522e061383af2f3a09d2cc1d69d36`: the reviewed patch (sha256 `453965d9d4757c62fb5097062e97aa257821241a40cb4a38ac3fa2a65b574ceb`), applied unchanged.

Figures from `git diff --stat ba2dd4b99 cdab973b6 -- . ':!docs/06_status' ':!.ops'`: 17 files, 294 insertions, 101 deletions.

| File | Change |
|---|---|
| `packages/contracts/src/submission.ts` | One shared rule: `PICK_UNITS_RULE` and `isValidPickUnits`, accepting 1 to 5 in steps of 0.5. |
| `packages/contracts/src/submission.test.ts` | Tests for the rule. |
| `apps/api/src/handlers/submit-pick.ts` | Refuses any other size, with a message naming the range and step, for every source except `alert-agent`, `board-construction`, `model-driven` and `system-pick-scanner`. `stake_units` is checked like `stakeUnits`. |
| `apps/api/src/smart-form-validation.ts` | Smart Form picks use the shared rule. |
| `apps/smart-form/lib/form-schema.ts` | The form uses the shared rule. Its lowest size is `PICK_UNITS_MIN` (1), and its quick choices are `[1, 1.5, 2, 3]`. |
| `apps/smart-form/app/submit/components/BetForm.tsx` | Takes its quick choices from the form schema instead of its own `[0.5, 1, 2, 3]`. |
| `apps/discord-bot/src/commands/pick.ts`, `apps/discord-bot/command-manifest.json` | `/pick` offers 1 to 5 and refuses other sizes before calling the API. |
| `docs/05_operations/SMART_FORM_V1_OPERATOR_SUBMISSION_CONTRACT.md` | The documented range. |
| `apps/api/src/http-integration.test.ts`, `apps/api/src/smart-form-validation.test.ts`, `apps/api/src/submission-service.test.ts`, `apps/discord-bot/src/discord-bot-foundation.test.ts`, `apps/smart-form/test/form-schema.test.ts`, `apps/smart-form/e2e/smart-form-submission.spec.ts` | Tests for the new limits. |
| `apps/api/src/t1-proof-work-2026092802-track-only-intent-live.test.ts` | Two live database tests: a 1.5 unit pick is saved and other sizes are refused without a saved pick; a saved 0.5 unit pick settles at its own size. |
| `apps/api/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts` | One line, a stake that fits the rule. |
| `.ops/work/WORK-2026121580.md` | The approved order. |

No migration, data change, deploy, or Discord command registration.

## SHA Binding

Merge SHA: a46be2f46b923d692118186f60d3ae84278e78e0
Verified source commit: cdab973b6e2522e061383af2f3a09d2cc1d69d36
