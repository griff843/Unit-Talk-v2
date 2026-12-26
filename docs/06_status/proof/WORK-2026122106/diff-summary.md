# Diff summary: WORK-2026122106

Source commit: 93d0ca7a4af59aa6f37f4fe08fb5d75e040024dc

| File | Change |
|---|---|
| `apps/api/src/controllers/override-promotion-controller.ts` | Return 409 `TRACK_ONLY_PICK` for `force_promote` on a Track Only pick, before any write and before the human capper check. |
| `apps/command-center/src/lib/promotion-presentation.ts` | Do not offer the board override on a Track Only pick, and say why. Earlier overrides and score qualifications still read as before. |
| `apps/api/src/promotion-edge-integration.test.ts` | F01 to F05. The existing `clvVersion: 2` fixtures are untouched. |
| `apps/command-center/src/lib/promotion-presentation.test.ts` | F06 to F08. |
| `apps/command-center/src/lib/track-only-pick-page.test.tsx` | New. Renders the real pick page from synthetic rows. |
| `apps/api/src/t1-proof-work-2026092802-track-only-intent-live.test.ts` | Two live tests that read full stored rows back from the database. |
| `.ops/work/WORK-2026122106.md` | The approved order. |

`package.json` and `page.tsx` are unchanged.

## Open gap

Suppress fails on a real database for every pick, on `main` as well as here. The live suppress control keeps failing by design until that is fixed under separate authority. See verification.md.

## Verification

See verification.md and evidence.json.

```
 .ops/sync/WORK-2026122106.yml                      | 569 +++++++++++++++++++++
 .ops/work/WORK-2026122106.md                       | 101 ++++
 .../controllers/override-promotion-controller.ts   |  16 +-
 apps/api/src/promotion-edge-integration.test.ts    | 229 +++++++++
 ...-work-2026092802-track-only-intent-live.test.ts |  99 ++++
 .../src/lib/promotion-presentation.test.ts         |  84 +++
 .../src/lib/promotion-presentation.ts              |  10 +-
 .../src/lib/track-only-pick-page.test.tsx          | 145 ++++++
 docs/06_status/lanes/WORK-2026122106.json          |  45 ++
 .../proof/WORK-2026122106/diff-summary.md          |  12 +
 .../proof/WORK-2026122106/verification.md          |  28 +
 11 files changed, 1334 insertions(+), 4 deletions(-)
```

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1999
