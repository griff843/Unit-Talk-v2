# Diff summary: WORK-2026121590

Code commit `0d387f2ee096cd756cdfb9e089c1eb0bb353e545`: the two approved patches applied unchanged, the configuration half (sha256 `18ef841e049e5dead035f12334b7e21e98bfb7b9ddd732bc3d620b4118be6494`) and the worker half v2 (sha256 `6dbe3ee9dc1f5809c87e3a6dfe826d6e1491d288ecd132515a47feb1a948806d`).

Figures from `git diff --stat c5f5e9bcb 0d387f2ee -- . ':!docs/06_status' ':!.ops'`: 6 files, 70 insertions, 7 deletions.

| File | Change |
|---|---|
| `packages/config/src/env.ts` | `loadEnvironment()` returns `UNIT_TALK_PICK_CARDS_ENABLED`, read in the shared order: process variable, `local.env`, `.env`, `.env.example`. |
| `packages/config/src/env.test.ts` | Four tests: each source alone turns cards on; the process wins over files and `local.env` over `.env`; the value is not corrected to `true`; the real `.env.example` has cards off. |
| `.env.example` | `UNIT_TALK_PICK_CARDS_ENABLED=false`, with one line saying turning it on is Griff's decision. |
| `apps/worker/src/index.ts` | The worker decides from `pickCardsEnabled(loadEnvironment())` instead of `pickCardsEnabled(process.env)`. |
| `apps/worker/src/runner.ts` | `pickCardsEnabled` takes any object with the switch. It is still on only for exactly `'true'`. |
| `apps/worker/src/pick-card-cases.ts` | The test rig gives tests that set no limits of their own a 30 s step and a 20 s drawing. The flaky test's edit check prints the step's log. Two assertions follow the new reader. |
| `.ops/work/WORK-2026121590.md` | The approved order. |

No migration, data change, deploy, or switch turned on.

## SHA Binding

Merge SHA: fa81e9fbf40b6c1a9734e0a5b96bf479d742892c
Verified source commit: 0d387f2ee096cd756cdfb9e089c1eb0bb353e545
