# Portable Hook Orchestration Layer

This document is the single orchestration contract for existing `.claude/hooks/**` scripts. It inventories the current hooks, defines a portable wrapper contract, and preserves current governance ownership boundaries without replacing or duplicating any hook implementation.

## 1. Inventory table

| Hook name | Trigger point | Purpose | Advisory vs blocking | Windows/POSIX compatible? |
| --- | --- | --- | --- | --- |
| `artifact-drift-check.sh` | `PostToolUse(Write\|Edit)` | Warn when generated artifacts are written under `src/`, and remind the operator to check `PROGRAM_STATUS.md` against lane manifests and merged work when it is edited | Advisory. Exits `2` for surfaced warning, `0` otherwise | Partial. POSIX shell works; depends on `bash`, `cat`, `grep`, and `python3`. On Windows this is Git Bash compatible, not native PowerShell portable |
| `agent-os-git-guard.mjs` | `PreToolUse(Bash\|PowerShell)` | Stop pushes to a protected branch, force pushes and bulk pushes | Blocking. Exits `2` to refuse the call, or asks the owner when the project policy sets `ask` | Yes. Pure Node, with no shell dependency in the script |
| `bash-safety-guard.sh` | `PreToolUse(Bash)` | Stop destructive shell patterns such as `git reset --hard`, `git clean -f`, `rm -rf`, and unqualified `DELETE FROM` | Blocking. Exits `2` to refuse the call, including when it cannot read the payload | Partial. POSIX shell works; depends on `bash`, `grep`, and `node`. Windows requires Git Bash |
| `mcp-db-write-guard.mjs` | `PreToolUse(mcp__.*)` | Ask before an MCP tool that can change a database or its deployment, whatever name its connector has | Asks for confirmation; it never refuses or allows a call by itself. Also asks when it cannot read the payload. If the script is missing or crashes the call is not stopped here, and the permission rules in `.claude/settings.json` still apply | Yes. Pure Node, with no shell dependency in the script |
| `session-summary.sh` | Stop hook | Print a compact summary of changed files at session end | Advisory. Always exits `0` | Partial. Uses `bash`, `git`, `wc`, `tr`, `head` and `sed`. Requires Unix-like tooling on Windows |
| `suggest-test-group.sh` | `PostToolUse(Write\|Edit)` | Suggest the most relevant `pnpm` test group from an edited file path | Advisory. Exits `2` for surfaced suggestion, `0` otherwise | Partial. Uses `bash`, `grep`, and `python3`. Windows requires Git Bash or equivalent |
| `untracked-scripts-check.sh` | `Stop` | Warn when untracked files remain in script folders at session end | Advisory. Always exits `0` | Partial. Uses `bash`, `git`, and `python3`. Windows requires Git Bash or equivalent |

## 2. Portable hook contract spec

The portable orchestration layer should treat each hook as a declarative unit with the following fields:

| Field | Meaning |
| --- | --- |
| `name` | Stable hook identifier, usually the script basename such as `bash-safety-guard` |
| `trigger` | Canonical lifecycle point where the hook runs, for example `PreToolUse`, `PostToolUse` or `Stop` |
| `authority` | Ownership boundary for the rule enforced by the hook. Values should include at least `governance`, `implementation`, or `operator-assist` |
| `failure-semantics` | Orchestrator interpretation of exit behavior. `blocking` means fail closed and stop the action on non-zero exit. `advisory` means always allow the action and surface guidance to the operator |
| `platform` | Execution target declaration. Recommended values: `posix`, `windows-git-bash`, `cross-platform-wrapper`, or `native-powershell` |

Recommended portable manifest shape:

```yaml
name: bash-safety-guard
trigger: PreToolUse
authority: governance
failure-semantics: blocking
platform: windows-git-bash
```

The orchestration layer must remain singular. This document is the canonical contract; do not introduce a second orchestration registry or parallel hook-classification document.

## 3. Category classification

| Hook name | Primary category |
| --- | --- |
| `bash-safety-guard.sh` | pre-implementation |
| `mcp-db-write-guard.mjs` | pre-implementation |
| `agent-os-git-guard.mjs` | pre-implementation |
| `suggest-test-group.sh` | post-implementation validation |
| `artifact-drift-check.sh` | proof validation |
| `session-summary.sh` | lane closeout |
| `untracked-scripts-check.sh` | lane closeout |

Category intent:

- `pre-implementation`: guardrails before code or command execution.
- `post-implementation validation`: targeted feedback after edits or commands.
- `proof validation`: evidence-quality checks that catch drift or missing operator follow-through.
- `lane closeout`: state preservation and end-of-session continuity.

## 4. Failure semantics

Portable orchestration must normalize hook outcomes into two modes only:

- Blocking hooks fail closed. Any non-zero exit stops the triggering action and must emit a clear remediation message that tells the operator what to fix next.
- Advisory hooks always exit `0` at the orchestration boundary, even if the underlying script uses an internal warning code such as `2`. The warning or suggestion is surfaced, but execution continues.

Current state:

- Two `PreToolUse` guards are blocking: `agent-os-git-guard.mjs` and `bash-safety-guard.sh`. Their commands in `.claude/settings.json` also refuse the call when a guard is missing, crashes or times out.
- The third, `mcp-db-write-guard.mjs`, asks for confirmation instead of refusing. That prompt is not the owner's authorization for a production change.
- Every other registered hook is advisory. An exit `2` from a `PostToolUse` hook surfaces a warning after the edit; it does not undo or stop it.
- `hook-input.mjs` is a helper used by the guards, not a registered hook.
- The path guard, the proof validator and the two session-state reminders were removed with the lane, tier and proof process. Reserved paths are now enforced on GitHub by `CODEOWNERS` and the required `independent-review` check, and Claude asks before it edits `.claude/settings.json` or `.claude/hooks/`.
- If any other hook is promoted to blocking later, the remediation text must be explicit and actionable, not just a generic failure banner.

## 5. Windows/PowerShell compatibility notes per hook

| Hook name | Compatibility note |
| --- | --- |
| `artifact-drift-check.sh` | Bash script with `python3` JSON parsing. Path normalization handles backslashes, but native PowerShell cannot execute it directly without a wrapper |
| `agent-os-git-guard.mjs` | Pure Node. The script is portable; its registered command still runs in a POSIX shell |
| `bash-safety-guard.sh` | Shell pattern matching is portable in POSIX environments; Windows portability depends on Git Bash and `node` |
| `mcp-db-write-guard.mjs` | Pure Node. The script is portable; its registered command expands `$CLAUDE_PROJECT_DIR`, so it needs a POSIX shell |
| `session-summary.sh` | Uses POSIX text utilities and assumes Git commands can be piped through `wc`, `head`, and `sed` |
| `suggest-test-group.sh` | Path normalization is Windows-aware, but execution still requires bash and `python3` |
| `untracked-scripts-check.sh` | Uses bash and `git`; falls back to a generic warning when `python3` is unavailable |

Portable wrapper guidance:

- Prefer a single orchestrator that can dispatch to bash scripts on POSIX and Windows Git Bash.
- If native PowerShell support is required later, add wrappers around the existing scripts instead of duplicating the governance logic in a second orchestration path.
- Preserve current hook names and trigger semantics so there is no duplicate orchestration layer.

## 6. Governance ownership note

The following hook is governance-owned and must not be reassigned to Codex:

| Hook name | Ownership note |
| --- | --- |
| `artifact-drift-check.sh` | Governance-owned. Not Codex-delegatable because it protects artifact hygiene and operator proof discipline |

Governance rule:

- `artifact-drift-check.sh` must remain explicitly marked as governance-owned, not Codex-delegatable, in any future orchestration manifest or wrapper layer.
