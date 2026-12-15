# Diff summary: WORK-2026121302

MERGE_SHA: b293f3a666f749e46e7fd24713722e81cfa97d27

## Summary

Verified source commit 6311b256e526e7030e664362bf863334b98fe420 (implementation c0d964837, the review fix a34099587, and main c45596135 merged in with no change to this lane's files). Later commits touch only `docs/06_status/lanes/**` and `docs/06_status/proof/**`.

Scope of this figure: the implementation files only (`.github/` and `scripts/`), excluding `docs/06_status/**`. Command: `git diff --stat origin/main...HEAD -- .github/ scripts/`

```
 .github/workflows/lane-check.yml               |  19 +-
 .github/workflows/live-schema-parity.yml       |   9 +-
 scripts/ci/live-schema-parity-workflow.test.ts |  38 +++
 scripts/lane-check.ts                          |   9 +-
 scripts/lane-contract.test.ts                  | 174 ++++++++++++++
 scripts/lane-contract.ts                       |  18 ++
 scripts/ops/proof-schema.test.ts               | 309 +++++++++++++++++++++++++
 scripts/ops/proof-schema.ts                    | 234 ++++++++++++++++++-
 8 files changed, 802 insertions(+), 8 deletions(-)
```

| File | Change |
|---|---|
| .github/workflows/live-schema-parity.yml | setup-cli pinned to 3.1.0, with the reason |
| .github/workflows/lane-check.yml | passes --issue; Linear triage skips an id Linear does not know |
| scripts/ci/live-schema-parity-workflow.test.ts | the pin is exact on every setup-cli step |
| scripts/ops/proof-schema.ts | privilege-only drill receipt profile, bound to GitHub's record of the PR's migrations |
| scripts/ops/proof-schema.test.ts | tests for that profile |
| scripts/lane-contract.ts | validateLaneAuthority admits the lane's own work order |
| scripts/lane-check.ts | forwards --issue |
| scripts/lane-contract.test.ts | own work order, CLI and workflow wiring, Linear step behaviour |
