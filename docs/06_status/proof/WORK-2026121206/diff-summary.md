# Diff summary: WORK-2026121206

This summary covers code SHA `4a3781eafd3eeb94d9a2fd2d8e683cf9f4095907`. The figures come from `git diff --stat origin/main...HEAD -- scripts/`, implementation files only, excluding `docs/06_status/**`:

```text
 scripts/ops/lane-start.test.ts | 32 ++++++++++++++++++++++++++++++++
 scripts/ops/lane-start.ts      |  6 ++++--
 2 files changed, 36 insertions(+), 2 deletions(-)
```

| File | Change |
|---|---|
| `scripts/ops/lane-start.ts` | `isPermittedControlRegistryPath` accepts `(?:UTV2|WORK)-\d+` for the sync yml and the lane manifest json, matching `preflight.ts` `isLaneRegistryPath`. A comment names the agreement test. |
| `scripts/ops/lane-start.test.ts` | Imports `isLaneRegistryPath` and adds `readmission 19b`: a 13-path shared fixture set asserting preflight's expected value and lane-start's agreement. |
| `.ops/work/WORK-2026121206.md` | The lane's own work order (registration). |
| `docs/06_status/lanes/WORK-2026121206.json`, `.ops/sync/WORK-2026121206.yml` | The lane manifest and sync metadata, from lane-start and link-pr. |
| `docs/06_status/proof/WORK-2026121206/*` | This proof bundle. |

Not changed: `assertCleanMainControlCheckout`, `preflight.ts`, and any other lane's files.

## SHA Binding

Merge SHA: cbf83a855cb7343427ab8dedf0c282a001d01425
PR: https://github.com/griff843/Unit-Talk-v2/pull/1924
