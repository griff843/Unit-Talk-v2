# Diff summary: WORK-2026120304

Upgrades vendored Agent-OS Core from 0.2.1 to 0.3.2 (`capabilities-2026.12.04`).

| File | Change |
|---|---|
| `.claude/hooks/agent-os-git-guard.mjs` | Core 0.3.2 git guard, which includes the 0.3.1 single-`&` separator fix |
| `.claude/hooks/agent-os-session-context.mjs` | New SessionStart hook (core 0.3.x), with the byte-order mark escaped |
| `.claude/settings.json` | Registers the session-context hook |
| `.agents/skills/model-routing/SKILL.md` | New model-routing skill |
| `.agent-os/capabilities.lock.json` | Lock re-pinned to core 0.3.2 |
| `scripts/agent-os-hooks.test.mjs` | Focused tests for the vendored hooks |
| `package.json` | Adds the hook tests to `test:agent-tools` |
| `.ops/work/WORK-2026120304.md` | Work order |
| Lane files | Manifest, sync file and this proof |

## SHA Binding

Merge SHA: pending merge
PR: pending
