# PROOF: WORK-2026122103

MERGE_SHA: 431d0826e63528dd40f2b83a14853d82a16cb846

Issue: WORK-2026122103
Tier: T1
Source commit: 40f2c4b1d7675a78a54e67733b8213f61da51edf
result: deferred_to_ci

## ASSERTIONS:

- [x] AC1 and AC2. Both files match the independent build at Agent-OS fc204f87b329123bbaa5e5f016c16af84c6be2fd. The workflow changes only the generated source and checksum.
- [x] AC3 and AC4. With fetch refused, client and simulated default-branch dispatch reach the state read. Old client fails on its default policy path. A missing configured policy fails before fetch. Another branch cannot dispatch.
- [x] AC5. The consumer configuration remains unchanged and local.
- [x] AC6. Two isolated vendored installs with --no-claude-skills and rollback each retained one guard. Rollback kept the hook and restored the original settings bytes.
- [ ] AC7. Full hosted proof and independent review of the final commit remain open.

## EVIDENCE:

```text
dcd3532a50c853b737f0539a3cba6f37066114ed84c59fc0e106d572f3880c37  .agent-os/vendor/lane-state.mjs
592a3bb681e95424f98ca53f1b50b92124420f709b3162a5bc948011c200b1a8  .github/workflows/lane-state-writer.yml
client and writer   lane_state_unreachable (offline-proof-read)
old client          Cannot load Agent-OS config (default concurrency-config.json)
missing policy      writer_config_invalid
other branch        writer_not_authorized
Verdict: PASS
Rules matched: (none) — no R-level artifacts required for this diff
```

## Verification

Desktop Codex verified the approved patch SHA256 7672d3735f27f90d55e92fea2cadafbbc377ce41a8f83d347d940f1587a803d7. Applied to the original order alone it yields tree 2c21b493b0ed90fcc5d0117c2cddd0e50bd74e9e. The governed lane adds only its required records.

- node --check .agent-os/vendor/lane-state.mjs passed.
- pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD passed.
- pnpm verify completed the static chain with 9911 passing tests, 0 failures, 19 skipped and 1 todo. It exited 1 at the staging identity check.
- pnpm test:db exited 1 before database access. The loopback containment placeholder is not a staging identity. Live proof remains deferred to CI.

## Merge SHA Binding

Merge SHA: `431d0826e63528dd40f2b83a14853d82a16cb846`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1997
