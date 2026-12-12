# Diff summary: WORK-2026113002

Code commit: `455d064ee3179803001f89f7e2b9a3506a6bba6e` (on `main` `9de358f6e`).

| File | Change |
|---|---|
| `scripts/ops/preflight.ts` | Imports `pathToFileURL`; the entrypoint check becomes `process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href`. |
| `scripts/ops/carry-forward-collect.ts` | Same entrypoint change. |
| `scripts/ops/ci-dispatch-watchdog.ts` | Same entrypoint change (`isMain` with `Boolean(process.argv[1])`). |
| `scripts/warehouse/retention.ts` | Same entrypoint change. |
| `scripts/ops/preflight.test.ts` | The binding-order test locates the `main()` guard by `if (` plus `import.meta.url === ` instead of the old literal text. |
| `scripts/ci/entrypoint-check-portability.test.ts` | New guard: scans `scripts/`, `apps/` and `packages/` for the broken form, with a `KNOWN_BROKEN` ratchet holding `scripts/ci/file-scope-guard.ts` at exactly 1. |
| `package.json` | Adds the new test to `test:ops`. |
| `.ops/work/WORK-2026113002.md` | Repo-owned work order. |
| `docs/06_status/proof/WORK-2026113002/*` | This proof. |

Lane metadata (`docs/06_status/lanes/WORK-2026113002.json`, `.ops/sync/WORK-2026113002.yml`) was written by `ops:lane-start` (singleton lane for `package.json`, approved by Griff on 2026-12-01).

## Effect

Before: on Windows, these four scripts imported cleanly and then did nothing; `pnpm ops:preflight` exited 0 without writing a token. On Linux and macOS, nothing changes.

After: their `main()` runs on every platform, and a test fails the build if the broken form returns. `scripts/ci/file-scope-guard.ts` is a T1-floor path and stays for its own T1 lane.

## SHA Binding

Merge SHA: 3d0055692b6d1aa093f7e46fb344f49ae4c5ca07
PR: #1863
