# Diff summary: WORK-2026113001

Adopts Agent-OS Core 0.2.1 from the pinned Agent-OS release `capabilities-2026.12.02` as committed, repo-owned files.

| File | Change |
|---|---|
| `.claude/settings.json` | One appended `PreToolUse` entry (matcher `Bash\|PowerShell`) that runs the push guard. Permissions and the 11 existing hooks are unchanged. |
| `.claude/hooks/agent-os-git-guard.mjs` | New. Node push guard: blocks pushes to `main` (including bare `git push` and `origin HEAD` while on `main`), bulk pushes and force or `+refspec` pushes. Fails open on malformed input. |
| `.agents/skills/owner-decisions/SKILL.md` | New Codex skill. |
| `.agents/skills/verify-before-claim/SKILL.md` | New Codex skill. |
| `.agents/skills/watch-pr/SKILL.md` | New Codex skill. |
| `.agents/skills/windows-portability/SKILL.md` | New Codex skill. |
| `.agent-os/capabilities.lock.json` | New. Install record: source, version and hash per file. |
| `.ops/work/WORK-2026113001.md` | Work order. |
| `docs/06_status/lanes/WORK-2026113001.json`, `.ops/sync/WORK-2026113001.yml` | Lane manifest and sync metadata from `ops:lane-start`. |
| `docs/06_status/proof/WORK-2026113001/*` | This proof bundle. |

## SHA Binding

Merge SHA: 8882bb86fd12476d802d8cac436a1750ba02b3e9
PR: https://github.com/griff843/Unit-Talk-v2/pull/1865
