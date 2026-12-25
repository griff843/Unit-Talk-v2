#!/usr/bin/env bash
# .claude/hooks/tier-c-path-guard.sh
# PreToolUse hook (matcher: Write|Edit): warns before writing to Tier C sensitive paths.
# Exit 0 = allow silently. Exit 2 = DENY (PreToolUse: any non-zero exit blocks
# the call and surfaces stderr to Claude). Fails closed (WORK-2026121101): an
# unreadable payload, a missing node, or a path that cannot be normalised
# against its repository root is denied, not allowed.
#
# Tier C paths are defined in docs/05_operations/DELEGATION_POLICY.md sensitive-path matrix.
# These paths require a recorded plan and an independent review, or the owner's merge approval for a reserved path before any change.
#
# MANIFEST-AUTHORIZED BYPASS (UTV2-961):
# If the path is in an active lane manifest's file_scope_lock, the write is
# pre-authorized for that lane. The warning is still emitted (exit 2) but
# includes authorization context so Claude can proceed without PM confirmation.
# Authorization requirements:
#   1. docs/06_status/lanes/{UTV2,UNI,WORK}-*.json exists with status != done/closed
#   2. The file path appears in file_scope_lock
#   3. The branch matches the lane's branch field
# All three must be true; otherwise the standard Tier C warning applies.
#
# PATH RESOLUTION (WORK-2026092501): Claude Code passes absolute paths. The repo
# root is resolved from the target itself (its nearest existing ancestor), so a
# write inside a lane worktree is checked against that worktree's branch and
# manifests, not the hook's cwd. A path outside any git repository is allowed.

input=$(cat)

hook_dir=$(dirname "${BASH_SOURCE[0]}")

# FAIL CLOSED (WORK-2026121101). Read file_path with node: a real JSON parse,
# forward slashes, and an upper-cased drive letter. An unreadable payload, or a
# missing or broken node, denies the write. The old `python3` parse returned ""
# under the Windows Store python3 stub (exit 49), and its grep fallback kept
# JSON escapes (C:\\x), so every Tier C write was allowed.
file_path=$(printf '%s' "$input" | node "$hook_dir/hook-input.mjs" file_path --path) || {
  echo "TIER-C GUARD: cannot read the hook payload (node missing, or the payload is malformed) — denying (fail-closed). Hook: tier-c-path-guard." >&2
  exit 2
}

[ -z "$file_path" ] && exit 0

# Strip a leading ./
file_path="${file_path#./}"

# Resolve the repo root the target belongs to. Relative paths resolve from cwd.
repo_root=""
case "$file_path" in
  /*|[A-Za-z]:/*)
    probe=$(dirname "$file_path")
    while [ -n "$probe" ] && [ ! -d "$probe" ]; do
      parent=$(dirname "$probe")
      [ "$parent" = "$probe" ] && break
      probe="$parent"
    done
    if [ "$probe" = "." ] || [ ! -d "$probe" ]; then
      # No ancestor of this absolute path exists (e.g. a drive-letter path on a
      # host without that drive), so it cannot be placed in or out of a
      # repository. Deny rather than guess.
      echo "TIER-C GUARD: cannot resolve where $file_path lives (no existing ancestor directory) — denying (fail-closed). Hook: tier-c-path-guard." >&2
      exit 2
    fi
    # Every enclosing directory with a .git entry (file or directory), innermost
    # first. A planted .git file (gitdir: nowhere) makes git fail, and a nested
    # one makes git report an inner root; neither may hide a Tier C path of an
    # outer repository (WORK-2026121101 review finding B3).
    git_roots=()
    d="$probe"
    while :; do
      [ -e "$d/.git" ] && git_roots+=("${d%/}")
      parent=$(dirname "$d")
      { [ "$parent" = "$d" ] || [ "$parent" = "." ]; } && break
      d="$parent"
    done
    if ! repo_root=$(git -C "$probe" rev-parse --show-toplevel 2>/dev/null); then
      repo_root=""
      if [ ${#git_roots[@]} -gt 0 ]; then
        echo "TIER-C GUARD: git cannot resolve the repository at ${git_roots[0]} for $file_path — denying (fail-closed). Hook: tier-c-path-guard." >&2
        exit 2
      fi
    fi
    abs_path="$file_path"
    case "$repo_root" in [a-z]:/*) repo_root="${repo_root^}" ;; esac
    # Drive-letter (Windows) paths compare case-insensitively; others exactly.
    case "$repo_root" in
      [A-Z]:/*) cmp_path="${file_path,,}"; cmp_root="${repo_root,,}" ;;
      *) cmp_path="$file_path"; cmp_root="$repo_root" ;;
    esac
    if [ -n "$repo_root" ] && [ "${cmp_path#"$cmp_root"/}" != "$cmp_path" ]; then
      file_path="${file_path:$((${#repo_root} + 1))}"
    elif [ -n "$repo_root" ]; then
      # The target sits in a repository, but its path does not start with that
      # repository's root as git prints it. Normalisation failed, so the
      # repo-relative Tier C match cannot be trusted. Legacy checkout layout
      # first, then deny.
      stripped=$(echo "$file_path" | sed 's|^.*/Unit-Talk-v2-main/||')
      if [ "$stripped" = "$file_path" ]; then
        echo "TIER-C GUARD: cannot normalise $file_path against its repository root $repo_root — denying (fail-closed). Hook: tier-c-path-guard." >&2
        exit 2
      fi
      file_path="$stripped"
      repo_root=""
    else
      # Not inside any git repository: legacy checkout layout, else not Tier C
      # (scratch and temp files).
      stripped=$(echo "$file_path" | sed 's|^.*/Unit-Talk-v2-main/||')
      [ "$stripped" = "$file_path" ] && exit 0
      file_path="$stripped"
    fi
    ;;
  *)
    repo_root=$(git rev-parse --show-toplevel 2>/dev/null)
    ;;
esac
[ -z "$repo_root" ] && repo_root="."

# Windows paths are case-insensitive: R/SUPABASE/migrations/x.sql is the same
# file as R/supabase/migrations/x.sql. Match case-insensitively when the target
# repository lives on a drive letter (WORK-2026121101 review finding B1).
tier_c_grep=(grep -qE)
case "$repo_root" in [A-Za-z]:/*) tier_c_grep=(grep -iqE) ;; esac

classify() {
  local file_path="$1"
  echo "$file_path" | "${tier_c_grep[@]}" '^supabase/migrations/' \
    && matched="$file_path" \
    && reason="Migration — Tier C. Owner approves the merge; serial merge required (never merge two migrations in one deploy)."

  echo "$file_path" | "${tier_c_grep[@]}" '^packages/contracts/src/' \
    && matched="$file_path" \
    && reason="Cross-package contracts — Tier C. Record the plan; independent review required."

  echo "$file_path" | "${tier_c_grep[@]}" '^packages/domain/src/' \
    && matched="$file_path" \
    && reason="Pure domain logic — Tier C. No I/O, no DB, no HTTP allowed. Record the plan; independent review required."

  echo "$file_path" | "${tier_c_grep[@]}" '^apps/api/src/distribution-service\.ts$' \
    && matched="$file_path" \
    && reason="Routing/gating/GOVERNANCE_BRAKE_SOURCES — Tier C. The owner approves the merge."

  echo "$file_path" | "${tier_c_grep[@]}" '^apps/api/src/auth\.ts$' \
    && matched="$file_path" \
    && reason="Auth/RBAC — Tier C. Security posture change; name it in the review."

  echo "$file_path" | "${tier_c_grep[@]}" '^apps/worker/' \
    && matched="$file_path" \
    && reason="Worker delivery adapters — Tier C. Exactly-one-DeliveryOutcome invariant must not drift."

  echo "$file_path" | "${tier_c_grep[@]}" '^packages/db/src/(lifecycle|repositories|runtime-repositories)\.ts$' \
    && matched="$file_path" \
    && reason="DB write authority / lifecycle FSM — Tier C."

  echo "$file_path" | "${tier_c_grep[@]}" '^packages/db/src/database\.types\.ts$' \
    && matched="$file_path" \
    && reason="GENERATED FILE — do not hand-edit. Regenerate only via: pnpm supabase:types"

  echo "$file_path" | "${tier_c_grep[@]}" '^docs/05_operations/DELEGATION_POLICY\.md$' \
    && matched="$file_path" \
    && reason="Self-amendment — Tier C regardless of diff size. PM must be in session."

  echo "$file_path" | "${tier_c_grep[@]}" '^\.github/workflows/proof-coverage-guard\.yml$' \
    && matched="$file_path" \
    && reason="Proof coverage guard — Tier C. Orchestrator cannot widen its own autonomy."

  echo "$file_path" | "${tier_c_grep[@]}" '^\.claude/(settings\.json$|hooks/)' \
    && matched="$file_path" \
    && reason="Safety hooks and their settings — Tier C. A lane must list this file, and the owner approves it by name."
}

matched=""
reason=""
classify "$file_path"
# Not Tier C under the innermost root: check it against every outer root too.
if [ -z "$matched" ] && [ -n "${abs_path:-}" ]; then
  for root in "${git_roots[@]}"; do
    case "$root" in
      [A-Za-z]:*) cmp_root="${root,,}"; cmp_abs="${abs_path,,}" ;;
      *) cmp_root="$root"; cmp_abs="$abs_path" ;;
    esac
    [ "${cmp_abs#"$cmp_root"/}" = "$cmp_abs" ] && continue
    rel="${abs_path:$((${#root} + 1))}"
    classify "$rel"
    if [ -n "$matched" ]; then
      file_path="$rel"
      repo_root="$root"
      break
    fi
  done
fi

if [ -n "$matched" ]; then
  # Check for manifest-authorized bypass before emitting full Tier C warning.
  # Requires: active lane manifest on current branch with file in file_scope_lock.
  current_branch=$(git -C "$repo_root" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
  # Empty means "not authorised". It used to start as the string "false",
  # which is non-empty, so `[ -n ]` below allowed the write whenever the
  # manifest check could not run (WORK-2026121101).
  manifest_authorized=""
  # shellcheck source=resolve-python.sh
  . "$hook_dir/resolve-python.sh" || PYTHON=()

  # Without a working Python the manifest cannot be checked, so the write is
  # treated as unauthorised and gets the Tier C denial below.
  if [ -n "$current_branch" ] && resolve_python; then
    manifest_authorized=$("${PYTHON[@]}" - "$file_path" "$current_branch" "$repo_root" <<'PYEOF'
import sys, json, os, glob

target_file = sys.argv[1]
current_branch = sys.argv[2]
lanes_dir = os.path.join(sys.argv[3], "docs/06_status/lanes")

manifests = []
for prefix in ("UTV2", "UNI", "WORK"):
    manifests.extend(glob.glob(os.path.join(lanes_dir, f"{prefix}-*.json")))

for manifest_path in manifests:
    try:
        with open(manifest_path) as f:
            m = json.load(f)
        if m.get("status") in ("done", "closed", "cancelled"):
            continue
        if m.get("branch") != current_branch:
            continue
        scope_lock = m.get("file_scope_lock", [])
        # Match exact path or glob-style prefix (ends with /**)
        for pattern in scope_lock:
            if pattern == target_file:
                print(m.get("issue_id", "unknown"))
                sys.exit(0)
            if pattern.endswith("/**") and target_file.startswith(pattern[:-3]):
                print(m.get("issue_id", "unknown"))
                sys.exit(0)
            if pattern.endswith("/*") and "/" in target_file:
                dir_part = target_file.rsplit("/", 1)[0] + "/"
                if dir_part == pattern[:-1]:
                    print(m.get("issue_id", "unknown"))
                    sys.exit(0)
    except Exception:
        pass

print("")
PYEOF
)
  fi

  if [ -n "$manifest_authorized" ]; then
    # Manifest-authorized: file is in an active lane's file_scope_lock.
    # Exit 0 so the write proceeds without user confirmation.
    # (Exit 2 was previously used here but Claude Code blocks on any non-zero exit.)
    exit 0
  fi

  echo "TIER-C WARNING: $matched" >&2
  echo "Reason: $reason" >&2
  echo "Confirm: correct tier classification, PM in session (or standing authorization applies). Hook: tier-c-path-guard." >&2
  exit 2
fi

exit 0
