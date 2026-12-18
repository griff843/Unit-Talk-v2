# Diff summary: WORK-2026121532

The automatic commit that closes a lane skips the shared staging database proof. Every product commit keeps its full proof.

| File | Change |
|---|---|
| `.github/workflows/ci.yml` | A job decides whether a push to `main` is only a lane close. If so, `staging-db-proof` is skipped, and `verify` works the answer out again before accepting that. |
| `scripts/ci/lane-record-push.mjs` (new) | The rule itself. Any doubt means the full proof. |
| `scripts/ci/staging-path-enforcement.test.ts` | Tests for each part of the rule. |
| `scripts/ci/ephemeral-db/ephemeral-proof.test.ts` | The proof-binding tests cover the new conditions. |
| `docs/05_operations/runtime_restart_and_deploy_sop.md` | Deploys start from a tag on a product commit with its own green staging proof. |
| `.ops/work/WORK-2026121532.md` | The work order. |

**This narrows when a check runs.** The lane taxonomy describes governance changes to `.github/**` as additions only. The authority for the exception is Griff's typed approval of 2026-12-15, quoted in the work order. It sets no precedent.

## SHA Binding

Merge SHA: dff13f59e664d860a4f50c7031a95549c727fe2d
Verified source SHA: 24dafa7956f38cd057dd2277b6287cf792978deb
