# PROOF: WORK-2026121548

MERGE_SHA: 161045dd28a9d2501db3a70bf7fc2e923371d0d3

Issue: WORK-2026121548
Tier: T1
result: pass
Verified source commit: 6e6a76e671df3b41e6a721bc93deb4b439d59f3b
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)
Deploy: NOT RUN

## ASSERTIONS:

- [x] Apart from its lane and proof records, the branch changes exactly the 36 documents in the order: 34 existing and 2 new.
- [x] Every Markdown link to a repository file points to a file that exists.
- [x] Each document that became a pointer file links to its own full original at a fixed commit.
- [x] No path was deleted.
- [x] The provider audit reports no more findings than main does.
- [x] No condition changed in the launch gate, the readiness contract or the provider lock. Only dated notes and one replaced reference were added.
- [x] A search for keys, email addresses, database addresses and IP addresses found none.
- [ ] **Not proven here:** the full suite on this commit (PR CI), anything about production, and whether each statement in the documents is true. The independent review covers the last one.

## EVIDENCE:

### Files

```text
6e6a76e671df3b41e6a721bc93deb4b439d59f3b
files: 36   2 A, 34 M
36 files changed, 1196 insertions(+), 1582 deletions(-)   (against main at b1f13967076e373de3ffc1761613748821d03201)
hashes ok   (36 files against the author's list, sha256 2fc372542ce07457bfdbd511043fd8d461d5bb028f975b87e73203ba3e22acae)
list ok     (the same 36 paths as the order's file scope)
```

No file has Windows line endings.

### Links and pointer files

```text
{ files: 36, links: 114, perm: 14, bad: [], anch: [] }
own original linked docs/03_product/MEMBER_ROLE_ACCESS_AUTHORITY.md 312 -> 21
own original linked docs/03_product/MEMBER_ROLE_ACCESS_READINESS_AUDIT.md 284 -> 18
own original linked docs/05_operations/DB_SCALING_STRATEGY.md 187 -> 20
own original linked docs/05_operations/EXECUTION_MAP.md 251 -> 21
own original linked docs/05_operations/PS_M1_COMMERCIAL_FOUNDATION_CONTRACT.md 139 -> 19
```

80 of the 114 links point inside this repository, and all 80 resolve. The other 34 are outside web links, which this check did not open. "perm" counts links to a fixed commit of this repository. Each was checked in Git. "anch" lists links to a heading that doesn't exist. The last two numbers are lines before and after.

### Provider audit

`scripts/audit-provider-scope.ts` exits with 1 on main and on this commit. Comparing the two outputs shows the same findings, 484 lines of output each. Seven lines moved by six lines in `PROVIDER_AUTHORITY_LOCK.md`, because a note was added above them.

### Tests that use these documents or their paths

```text
scripts/ci/file-scope-guard.test.ts # pass 54 # fail 0
scripts/ci/direct-main-push-guard.test.ts # pass 19 # fail 0
scripts/ci/staging-path-enforcement.test.ts # pass 65 # fail 0
scripts/ci/concurrency-doc-drift-guard.test.ts # pass 19 # fail 0
scripts/ops/approval-carry-forward.test.ts # pass 52 # fail 0
scripts/ops/carry-forward-collect.test.ts # pass 29 # fail 0
scripts/ops/system-alignment-check.test.ts # pass 8 # fail 0
apps/discord-bot/src/discord-bot-foundation.test.ts # pass 115 # fail 0
system-alignment-check: verdict=PASS fail=0 warn=0
packages/invariants/src/engine.test.ts # pass 76 # fail 1
```

The one failure, "rolled-back exception: throws and emits governance-exception-expired", is the same on main at b1f13967076e373de3ffc1761613748821d03201: 76 pass, 1 fails. The other ten test files in `packages/invariants` pass.

### Independent review

An independent review of the draft asked for four more files, and they are included. It then reviewed the first version of this PR and asked for three small text fixes, and they are included too. The documents changed three times after that version. Eleven were updated for rulings the owner made later the same day. Six were then updated for the release that went live that afternoon, two trial rules and a few more founder points. The same six were updated once more for the VIP+ price, what is set up in Whop, and the staging test of the odds path. The reviewer checked each change before this push. The review of this exact head follows on the PR.

## Verification

The commands and their output are above. **Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` on the PR head.

## Runtime Verification

None before the merge, on 6e6a76e671df3b41e6a721bc93deb4b439d59f3b. This change is documents only. Nothing was deployed, and no staging or production system was read or changed.

## Known limits

- The human-led launch gate is approved, but its text isn't here. Today's gate applies as written until that text merges.
- Units of 1 to 5 in half steps are recorded here. The code still accepts other sizes.
- Agent instructions, skills and hooks still point to some archived documents. A separate change follows.

## Merge SHA Binding

Merge SHA: `161045dd28a9d2501db3a70bf7fc2e923371d0d3`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1950
