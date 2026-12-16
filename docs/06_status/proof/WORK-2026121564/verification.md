# PROOF: WORK-2026121564

MERGE_SHA: pending merge

Issue: WORK-2026121564
Tier: T1
result: pass
Verified source commit: d2343fb6d799295bff90e0d72fd58b90bc82eff0
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)
Deploy: NOT RUN

## ASSERTIONS:

- [x] Apart from its lane and proof records, the branch changes exactly the eight documents in the order.
- [x] Each of the eight files matches the version the reviewer approved, byte for byte.
- [x] No active document still says that the gate's text is to follow.
- [x] No number in the readiness contract changes. The lines removed there are status notes only.
- [x] P5 stays frozen, and the constitution file itself isn't edited.
- [x] Every link to a repository file in the eight documents points to a file that exists.
- [x] The provider audit reports exactly the same findings as main.
- [x] A search of the added lines for keys, email addresses, database addresses and IP addresses found none.
- [ ] **Not proven here:** the full suite on this commit (PR CI), and anything about production. This gate has not been passed by anyone.

## EVIDENCE:

### Files

Command: `git diff --stat` against main at 1962ef07ca87bf4e68f984f5172c774f7214db6c, the eight files only.

```text
d2343fb6d799295bff90e0d72fd58b90bc82eff0
8 files changed, 69 insertions(+), 26 deletions(-)
WORK-2026121564.patch: OK   (sha256 d641ada887b1451e9438b27695225b83a7dff7132772af549eabbaacdf272d35)
```

### Conditions removed or replaced in the launch gate

Command: `git show d2343fb6d -- docs/05_operations/LAUNCH_GATE_DEFINITION.md`, table lines removed:

```text
-| Win-rate / edge strength | P3 cert |
-| Public Discord enablement | Tier B gate complete + PM approval |
-| Customer-money readiness | P5 unfreeze + Tier C gate + PM approval |
-| Subscription/payment flow | P5 scope + separate PM approval |
```

What replaces them:

- **Win rate and edge strength:** still needs the model verdict, when offered as proof of an edge.
- **Public Discord:** unchanged for system picks. Human picks get a second route: the human-led launch gate and the owner's approval.
- **Customer money:** unchanged for holding, betting or investing a customer's money.
- **Membership payments:** now need the human-led launch gate and the owner's separate approval, and are no longer part of the frozen program.

The owner confirms these by approving this merge.

### Links

```text
links 21 bad 0
```

### Provider audit

`scripts/audit-provider-scope.ts` exits with 1 on main and on this commit, with 484 lines of output each and no difference between them.

### Tests that use these documents or their paths

```text
apps/discord-bot/src/discord-bot-foundation.test.ts # pass 115 # fail 0 # skipped 0
scripts/ci/staging-path-enforcement.test.ts # pass 65 # fail 0 # skipped 0
scripts/ops/carry-forward-collect.test.ts # pass 29 # fail 0 # skipped 0
scripts/ops/preflight.test.ts # pass 92 # fail 0 # skipped 0
scripts/ops/shared.test.ts # pass 147 # fail 0 # skipped 0
scripts/ci/file-scope-guard.test.ts # pass 54 # fail 0 # skipped 0
system-alignment: verdict=PASS fail=0 warn=0
```

### Independent review

The reviewer asked for two changes to the first version: a wider CLV rule, and a statement on win rates from fewer than 50 picks. Both are in. The reviewer then approved the order and this exact patch.

## Verification

The commands and their output are above. **Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` on the PR head.

## Runtime Verification

None before the merge, on d2343fb6d799295bff90e0d72fd58b90bc82eff0. This change is documents only. Nothing was deployed, and no staging or production system was read or changed.

## Known limits

- The owner still has to choose how win rates from fewer than 50 picks are shown. This text says they may be published at any size. If the owner chooses otherwise, the text changes before the merge.
- The gate asks for a proven injury and lineup source. Public documents of the odds provider don't show confirmed lineups. That condition isn't changed here.
- Two fixes to CLV are still to be built. Until both are live, no CLV figure may be published.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1952
