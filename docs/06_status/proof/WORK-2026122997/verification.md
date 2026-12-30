# PROOF: WORK-2026122997

MERGE_SHA: 9959abbc670a6e3990dd8b7663253e14ddb6205c

Issue: WORK-2026122997
Tier: T1
Verified source commit: 0533781f83ce87cb143b2f4d41dd9bc993297c5f
result: pass
Scope: static checks and hosted CI on the source commit. Behavior after the merge is not verified.

## ASSERTIONS:

- [x] `verify` passed on the source commit.
- [x] Codex reviewed `1cb8448da385d79a941209536b9451b066fe4bdb` and found nothing. The source commit adds only this lane's record, sync file and proof templates to it.
- [x] The system alignment and automation coverage checks inside `verify` passed with the new workflow in place.
- [x] The change edits no required check and no branch protection. Those live in repository settings, which a merge does not touch.
- [ ] `independent-review` has not run yet: it runs from `main`, so its first real result comes after the merge.

## EVIDENCE:

```
# tests 10919
# pass 10899
# fail 0
# skipped 19
# todo 1
```

Totals are summed over every test group in the `pr-static` job.

## Verification

[CI on the source commit](https://github.com/griff843/Unit-Talk-v2/actions/runs/52790935904):

- pr-static = success
- ephemeral-db-proof / Fresh install + live suites = success
- ephemeral-db-proof / Upgrade from production schema + live suites = success
- ephemeral-db-proof / Upgrade leg catches a breaking migration (mutation) = success
- ephemeral-db-proof / Cancellation-recovery drill = success
- verify = success

[Codex review of `1cb8448da385d79a941209536b9451b066fe4bdb`](https://github.com/griff843/Unit-Talk-v2/pull/2096#issuecomment-8225518066): no findings. The final commit gets its own review before the merge.

`pr-static` runs `pnpm verify:static`, the static part of `pnpm verify`. The database parts are the `ephemeral-db-proof` jobs above. The full `pnpm verify` was not run as one command.

`pnpm test:db` was not run separately. No deployment was run.

## Merge SHA Binding

Merge SHA: `9959abbc670a6e3990dd8b7663253e14ddb6205c`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2096
