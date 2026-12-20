# PROOF: WORK-2026121996

MERGE_SHA: 0a623e31ca7419f02361bf2e9d9aa86f1bcd3d07

Issue: WORK-2026121996
Tier: T1

## ASSERTIONS:

- [x] T1 always requires both baseline checks.
- [x] Eligible T2 repeats require both pass times for the same HEAD in the same checkout.
- [x] The environment stop preserves the blocking verdict and the existing cache. Dry runs do not remove tokens.
- [x] The cache shape and token TTL are unchanged.

## EVIDENCE:

The zero-context diff against 49514023e contains only the five requested spec passages at original lines 42, 179, 198, 493 and 512. The implementation reference is #1989. The source hash is in evidence.json.

Checked at `99775ee73ff9464df5a099e1be6abd9d22f66174` before this evidence-only edit.

```text
$ pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 8
Rules matched: (none) — no R-level artifacts required for this diff
```

## Verification

Source `9f31310d5b552dc8a23b94ee3c8863e48bb462ba`. Ubuntu, Node 22.24.0 and pnpm 10.29.3.

- Merge risk reported no hard failures, blocks or forecast conflicts and six warnings.
- Full T1 preflight passed with 42 results. PT1 reported blocked_by_containment. Live proof is deferred to the protected merge workflow.
- `pnpm verify` passed its static stage including `pnpm type-check` and `pnpm test`. Local live verification stopped at the staging guard, exit 1. No staging credentials supplied or staging workflow dispatched.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` passed with no matching rules.

## Merge SHA Binding

Merge SHA: `0a623e31ca7419f02361bf2e9d9aa86f1bcd3d07`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1990
