# PROOF: WORK-2026121102

MERGE_SHA: 5bbe25dcf9426911bf2f012dec3fe024bdd6cb1b

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Generated at: 2026-12-11T16:30:13.541Z
Issue: WORK-2026121102
Tier: T3
Lane type: hygiene
Branch: claude/work-2026121102-url-pathname-double-drive
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/1911
Head SHA: b2d01d4aaf1374b9088b363ff290e2cb4a6ba136
result: pass

## ASSERTIONS:

- [x] The diagnosis is a test defect: `new URL(...).pathname` gives `/C:/...` on Windows, which readFileSync resolves to `C:C:...`. No runtime file changed.
- [x] Fixed with `fileURLToPath`. No skip, no loosened assertion, no deleted case.
- [x] Mutation control: restoring the old line makes the case fail again on Windows.
- [x] Runtime sweep: the only runtime `.pathname` (truth-check-lib.ts:2285) parses a GitHub URL, not a file path.

## EVIDENCE:

```
npx tsx --test scripts/ops/lane-manifest.test.ts (Windows)
before: 49 tests, 48 pass, 1 fail (ENOENT C:C:...scriptsopsscope-release.ts)
after:  49 tests, 49 pass, 0 fail
mutation control (old line restored): 48 pass, 1 fail; fix restored: 49 pass
npx eslint scripts/ops/lane-manifest.test.ts: exit 0
```

## Verification
- [x] The lane-manifest.test.ts run on Windows above
- [x] eslint clean
- [ ] CI verify (Linux) at the exact head: see the PR checks
