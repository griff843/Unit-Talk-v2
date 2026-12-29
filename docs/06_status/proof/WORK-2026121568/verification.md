# PROOF: WORK-2026121568

MERGE_SHA: 808ee26887372d45dc14c8a6533b3f6b80989611

Issue: WORK-2026121568
Tier: T3
result: pass

Verified source 2cd80fee140212e3b19c97348c7e923ed9331230 against main ed000cdd5fc0fb86a96d8590750d37ab7eb67af9. [PR #1955](https://github.com/griff843/Unit-Talk-v2/pull/1955). Later commits change only the lane, sync and proof records.

## ASSERTIONS:

- [x] AC1. Before the change, `ci-doctor --scope workflows` names exactly the 21 secrets this change adds, in 10 workflows. After it, CW6 passes for all 75 workflows. The command still exits 1 for nine other failures, which are out of scope and the same before and after.
- [x] AC2. `ci-doctor --scope artifacts` passes.
- [x] AC3. Each new entry's `used_by`, `scope` and `environment` match the workflows. The 50 existing entries are unchanged and in the same order, and no name is listed twice.
- [x] AC4. The diff holds no secret value.

## EVIDENCE:

All commands ran on the owner's PC with no GitHub token set and an empty GitHub CLI config folder.

### AC1: `pnpm ops:ci-doctor -- --scope workflows`

Before, on main ed000cdd5fc0fb86a96d8590750d37ab7eb67af9:

```text
[FAIL] CW6 - ci.yml, merge-proof-recovery.yml, proof-gate.yml, proof-regression.yml, staging-db-proof.yml,
             staging-fixture-reap.yml, t1-proof-gate.yml (each): CI_SUPABASE_URL, CI_SUPABASE_PROJECT_REF,
             CI_SUPABASE_SECRET_KEY, CI_SUPABASE_PUBLISHABLE_KEY
[FAIL] CW6 - deploy.yml: UNIT_TALK_CC_API_KEY, COMMAND_CENTER_AUTH_TOKEN, COMMAND_CENTER_AUTH_USERNAME,
             COMMAND_CENTER_AUTH_PASSWORD, UNIT_TALK_COMMAND_CENTER_DOMAIN, COMMAND_CENTER_ALLOWED_EMAILS,
             COMMAND_CENTER_GOOGLE_CLIENT_ID, COMMAND_CENTER_GOOGLE_CLIENT_SECRET,
             UNIT_TALK_GAME_THREADS_CHANNEL_ID, DISCORD_TRIAL_ROLE_ID
[FAIL] CW6 - shadow-parity-required.yml: SHADOW_PARITY_SUPABASE_URL, SHADOW_PARITY_READ_ONLY_KEY
[FAIL] CW6 - warehouse-archive-conveyor.yml: UNIT_TALK_WAREHOUSE_S3_ENDPOINT, UNIT_TALK_WAREHOUSE_S3_REGION,
             UNIT_TALK_WAREHOUSE_S3_BUCKET, UNIT_TALK_WAREHOUSE_S3_ACCESS_KEY_ID,
             UNIT_TALK_WAREHOUSE_S3_SECRET_ACCESS_KEY
CW6: 65 pass, 10 fail
VERDICT: FAIL  (pass: 285, fail: 19, skip: 0, infra: 0)   exit 1
```

The ten CW6 lines are shortened: the seven staging workflows are written as one.

After, on 2cd80fee140212e3b19c97348c7e923ed9331230:

```text
CW6: 75 pass, 0 fail
VERDICT: FAIL  (pass: 295, fail: 9, skip: 0, infra: 0)   exit 1

The nine that remain, unchanged by this work:
CW4 ci.yml, lane-pr-binding.yml, merge-proof-recovery.yml, required-check-refresh.yml, tier-label-apply.yml
CW5 ci.yml, db-health-tripwire.yml, live-schema-parity.yml, schema-baseline-dump.yml
```

### AC2: `pnpm ops:ci-doctor -- --scope artifacts`

```text
[PASS] CA1 - required secrets inventory exists and is parseable
[PASS] CA2 - required CI checks inventory exists and is parseable
[PASS] CA3 - truth model tier names parse as expected
VERDICT: PASS  (pass: 3, fail: 0, skip: 0, infra: 0)   exit 0
```

### AC3: a script compared every new entry with every workflow file

```text
entries before 50 after 71 new 21 duplicates 0
existing entries unchanged, same order: true
mismatches in used_by, scope or environment: 0
```

The line behind each `required` value, read on main ed000cdd5fc0fb86a96d8590750d37ab7eb67af9:

| Secret | `required` | Line |
|---|---|---|
| `UNIT_TALK_CC_API_KEY`, `COMMAND_CENTER_AUTH_TOKEN`, `COMMAND_CENTER_AUTH_USERNAME`, `COMMAND_CENTER_AUTH_PASSWORD` | false | `.github/workflows/deploy.yml:163-183`: checked only when Command Center is enabled. The token or the pair is enough |
| `UNIT_TALK_COMMAND_CENTER_DOMAIN`, `COMMAND_CENTER_ALLOWED_EMAILS`, `COMMAND_CENTER_GOOGLE_CLIENT_ID`, `COMMAND_CENTER_GOOGLE_CLIENT_SECRET` | false | `.github/workflows/deploy.yml:188-205`: checked only when its public address is on |
| `DISCORD_TRIAL_ROLE_ID` | false | `.github/workflows/deploy.yml:1036` and `:1992`: written only when it is set |
| `UNIT_TALK_GAME_THREADS_CHANNEL_ID` | false | `.github/workflows/deploy.yml:379-385`: a warning, and game threads stay off |
| `SHADOW_PARITY_SUPABASE_URL`, `SHADOW_PARITY_READ_ONLY_KEY` | true | `.github/workflows/shadow-parity-required.yml:164-168`: the check exits 1 |
| `CI_SUPABASE_URL`, `CI_SUPABASE_PROJECT_REF`, `CI_SUPABASE_SECRET_KEY` | true | `.github/workflows/ci.yml:129-134`: the job exits 1 |
| `CI_SUPABASE_PUBLISHABLE_KEY` | false | `.github/workflows/ci.yml:129` leaves it out of the names it checks; `:162` writes it as `SUPABASE_ANON_KEY` |
| The five `UNIT_TALK_WAREHOUSE_S3_*` names | true | `scripts/warehouse/config.ts:143-185`: all five are needed, or the archive refuses to run |

### AC4: search of the added lines

```text
key prefixes, tokens, database or project addresses: 0
strings of 40 or more characters: commit hashes, file paths and one of the listed names
```

## Verification

- The commands above ran on the verified source.
- `npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: PASS, no rule matched.
- `pnpm type-check` and `pnpm test` ran on main ed000cdd5fc0fb86a96d8590750d37ab7eb67af9 in this lane's start check, and passed. They were not run on this branch on the owner's PC.
- `pnpm verify` was not run on the owner's PC for this change. CI runs it on the pull request's head.

Not done: no secret was read, added or changed, so this doesn't show that any of them is set in GitHub.

## Merge SHA Binding

Merge SHA: `808ee26887372d45dc14c8a6533b3f6b80989611`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1955
