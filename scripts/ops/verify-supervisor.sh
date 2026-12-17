#!/usr/bin/env bash
# verify-supervisor.sh — UTV2-1012
# Runs ON the production server (called via SSH from ops-supervisor-status GHA workflow).
# Captures docker service state for all unit-talk containers and writes a JSON result file.
# Exit 0 = PASS (all services running, api healthy, restart counts < 10)
# Exit 1 = FAIL (any service missing, exited, unhealthy, or restart-looping)
#
# It also prints each running unit-talk container's memory: the peak since the
# container started, current use and limit. Numbers only, because the workflow
# log is public. Memory never changes the verdict, and nothing here writes to
# Docker or the containers.
set -euo pipefail

DEPLOY_PATH="${DEPLOY_PATH:-/opt/unit-talk}"
OUTPUT_FILE="$DEPLOY_PATH/supervisor-status.json"

SERVICES=(
  unit-talk-api-1
  unit-talk-worker-1
  unit-talk-ingestor-1
  unit-talk-discord-bot-1
)

CHECKED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
VERDICT="PASS"
FAILURES=()

# ── per-service collection ────────────────────────────────────────────────────
collect_service_data() {
  local svc="$1"
  local state health restarts image started

  state=$(docker inspect "$svc" \
    --format='{{.State.Status}}' 2>/dev/null || echo "missing")
  health=$(docker inspect "$svc" \
    --format='{{if .State.Health}}{{.State.Health.Status}}{{end}}' 2>/dev/null || echo "")
  # Normalise empty health (no healthcheck configured) to "none"
  [[ -z "$health" ]] && health="none"
  restarts=$(docker inspect "$svc" \
    --format='{{.RestartCount}}' 2>/dev/null || echo "-1")
  image=$(docker inspect "$svc" \
    --format='{{.Config.Image}}' 2>/dev/null || echo "unknown")
  started=$(docker inspect "$svc" \
    --format='{{.State.StartedAt}}' 2>/dev/null || echo "unknown")

  printf '%s\t%s\t%s\t%s\t%s\n' "$state" "$health" "$restarts" "$image" "$started"
}

# Store collected data in parallel arrays (bash 3 compat — no assoc arrays needed)
SVC_NAMES=()
SVC_STATES=()
SVC_HEALTHS=()
SVC_RESTARTS=()
SVC_IMAGES=()
SVC_STARTEDS=()

for svc in "${SERVICES[@]}"; do
  IFS=$'\t' read -r state health restarts image started < <(collect_service_data "$svc")
  SVC_NAMES+=("$svc")
  SVC_STATES+=("$state")
  SVC_HEALTHS+=("$health")
  SVC_RESTARTS+=("$restarts")
  SVC_IMAGES+=("$image")
  SVC_STARTEDS+=("$started")
done

# ── verdict logic ─────────────────────────────────────────────────────────────
for i in "${!SVC_NAMES[@]}"; do
  svc="${SVC_NAMES[$i]}"
  state="${SVC_STATES[$i]}"
  health="${SVC_HEALTHS[$i]}"
  restarts="${SVC_RESTARTS[$i]}"

  if [[ "$state" != "running" ]]; then
    FAILURES+=("$svc: state=$state (expected running)")
    VERDICT="FAIL"
  fi

  # api must report docker healthcheck as healthy
  if [[ "$svc" == "unit-talk-api-1" && "$health" != "healthy" ]]; then
    FAILURES+=("$svc: health=$health (expected healthy)")
    VERDICT="FAIL"
  fi

  # restart count >= 10 indicates a crash loop
  if [[ "$restarts" =~ ^[0-9]+$ ]] && (( restarts >= 10 )); then
    FAILURES+=("$svc: restartCount=$restarts (threshold: <10, possible crash loop)")
    VERDICT="FAIL"
  fi
done

# ── memory per container ──────────────────────────────────────────────────────
# Read from the host's cgroup files, so nothing runs inside a container.
# memory.peak needs cgroup v2 on Linux 5.19 or later. On cgroup v1 the same
# number is memory.max_usage_in_bytes. Anything unreadable is "unavailable".
CGROUP_ROOT="${CGROUP_ROOT:-/sys/fs/cgroup}"

read_number() {
  local value
  [[ -r "$1" ]] || return 1
  value=$(tr -d '[:space:]' < "$1" 2>/dev/null) || return 1
  [[ "$value" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$value"
}

collect_memory() {
  local svc="$1" id limit dir peak="" current="" source="no-cgroup-files"
  id=$(docker inspect "$svc" --format='{{.Id}}' 2>/dev/null) || id=""
  limit=$(docker inspect "$svc" --format='{{.HostConfig.Memory}}' 2>/dev/null) || limit=""
  [[ "$limit" =~ ^[1-9][0-9]*$ ]] || limit=""
  if [[ ! "$id" =~ ^[0-9a-f]{12,64}$ ]]; then
    printf '%s|||%s|no-container\n' "$svc" "$limit"
    return 0
  fi
  for dir in "$CGROUP_ROOT/system.slice/docker-$id.scope" "$CGROUP_ROOT/docker/$id"; do
    [[ -d "$dir" ]] || continue
    current=$(read_number "$dir/memory.current") || current=""
    if peak=$(read_number "$dir/memory.peak"); then source="memory.peak"; else peak=""; source="no-memory.peak"; fi
    [[ -n "$limit" ]] || limit=$(read_number "$dir/memory.max") || limit=""
    printf '%s|%s|%s|%s|%s\n' "$svc" "$peak" "$current" "$limit" "$source"
    return 0
  done
  for dir in "$CGROUP_ROOT/memory/system.slice/docker-$id.scope" "$CGROUP_ROOT/memory/docker/$id"; do
    [[ -d "$dir" ]] || continue
    current=$(read_number "$dir/memory.usage_in_bytes") || current=""
    if peak=$(read_number "$dir/memory.max_usage_in_bytes"); then source="memory.max_usage_in_bytes"; else peak=""; source="no-peak-file"; fi
    printf '%s|%s|%s|%s|%s\n' "$svc" "$peak" "$current" "$limit" "$source"
    return 0
  done
  printf '%s|||%s|%s\n' "$svc" "$limit" "$source"
}

MEMORY_ROWS=()
MEMORY_CONTAINERS=()
while IFS= read -r name; do
  if [[ "$name" =~ ^unit-talk-[a-z0-9-]+$ ]]; then MEMORY_CONTAINERS+=("$name"); fi
done < <(docker ps --filter 'name=unit-talk-' --format '{{.Names}}' 2>/dev/null | sort || true)
(( ${#MEMORY_CONTAINERS[@]} > 0 )) || MEMORY_CONTAINERS=("${SERVICES[@]}")
for svc in "${MEMORY_CONTAINERS[@]}"; do
  MEMORY_ROWS+=("$(collect_memory "$svc" || printf '%s||||unavailable' "$svc")")
done

# ── human-readable table to stdout ───────────────────────────────────────────
printf '\n%-35s %-10s %-12s %-10s %s\n' "SERVICE" "STATE" "HEALTH" "RESTARTS" "IMAGE"
printf '%0.s-' {1..90}; printf '\n'
for i in "${!SVC_NAMES[@]}"; do
  printf '%-35s %-10s %-12s %-10s %s\n' \
    "${SVC_NAMES[$i]}" \
    "${SVC_STATES[$i]}" \
    "${SVC_HEALTHS[$i]}" \
    "${SVC_RESTARTS[$i]}" \
    "${SVC_IMAGES[$i]}"
done
printf '%0.s-' {1..90}; printf '\n'
printf 'Checked at: %s\n' "$CHECKED_AT"
printf 'Verdict:    %s\n' "$VERDICT"
if (( ${#FAILURES[@]} > 0 )); then
  printf 'Failures:\n'
  for f in "${FAILURES[@]}"; do
    printf '  - %s\n' "$f"
  done
fi
printf '\n'

mib() { [[ -n "$1" ]] && awk -v b="$1" 'BEGIN { printf "%.1f", b / 1048576 }' || printf 'unavailable'; }
printf 'Memory since each container started (MiB)\n'
printf '%-35s %-12s %-12s %-12s %-14s %s\n' "CONTAINER" "PEAK" "CURRENT" "LIMIT" "PEAK/LIMIT" "SOURCE"
printf '%0.s-' {1..105}; printf '\n'
MEMORY_NOTES=()
for row in "${MEMORY_ROWS[@]}"; do
  IFS='|' read -r m_name m_peak m_current m_limit m_source <<< "$row"
  share="unavailable"
  if [[ -n "$m_peak" && -n "$m_limit" ]]; then
    share=$(awk -v p="$m_peak" -v l="$m_limit" 'BEGIN { printf "%.1f%%", 100 * p / l }')
  fi
  printf '%-35s %-12s %-12s %-12s %-14s %s\n' "$m_name" "$(mib "$m_peak")" "$(mib "$m_current")" \
    "$( [[ -n "$m_limit" ]] && mib "$m_limit" || printf 'none' )" "$share" "$m_source"
  case "$m_source" in
    no-memory.peak) MEMORY_NOTES+=("memory.peak isn't available on this server. It needs cgroup v2 on Linux 5.19 or later.") ;;
    no-cgroup-files) MEMORY_NOTES+=("$m_name: no memory files found under $CGROUP_ROOT.") ;;
    no-container) MEMORY_NOTES+=("$m_name: container not found.") ;;
  esac
done
printf '%0.s-' {1..105}; printf '\n'
if (( ${#MEMORY_NOTES[@]} > 0 )); then
  printf '%s\n' "${MEMORY_NOTES[@]}" | sort -u
fi
printf '\n'

# ── build JSON using python3 (guarantees valid output) ───────────────────────
mkdir -p "$(dirname "$OUTPUT_FILE")"

# Pass data to python via env to avoid quoting/injection issues
PYTHON_CHECKED_AT="$CHECKED_AT" \
PYTHON_VERDICT="$VERDICT" \
PYTHON_FAILURES="$(IFS=$'\n'; echo "${FAILURES[*]+"${FAILURES[*]}"}")" \
PYTHON_SVC_NAMES="$(IFS=$'\n'; echo "${SVC_NAMES[*]}")" \
PYTHON_SVC_STATES="$(IFS=$'\n'; echo "${SVC_STATES[*]}")" \
PYTHON_SVC_HEALTHS="$(IFS=$'\n'; echo "${SVC_HEALTHS[*]}")" \
PYTHON_SVC_RESTARTS="$(IFS=$'\n'; echo "${SVC_RESTARTS[*]}")" \
PYTHON_SVC_IMAGES="$(IFS=$'\n'; echo "${SVC_IMAGES[*]}")" \
PYTHON_SVC_STARTEDS="$(IFS=$'\n'; echo "${SVC_STARTEDS[*]}")" \
PYTHON_MEMORY="$(IFS=$'\n'; echo "${MEMORY_ROWS[*]+"${MEMORY_ROWS[*]}"}")" \
PYTHON_OUTPUT_FILE="$OUTPUT_FILE" \
python3 - <<'PYEOF'
import json, os, sys

def lines(env_key):
    val = os.environ.get(env_key, "")
    return [l for l in val.split("\n") if l] if val else []

names    = lines("PYTHON_SVC_NAMES")
states   = lines("PYTHON_SVC_STATES")
healths  = lines("PYTHON_SVC_HEALTHS")
restarts = lines("PYTHON_SVC_RESTARTS")
images   = lines("PYTHON_SVC_IMAGES")
starteds = lines("PYTHON_SVC_STARTEDS")
failures = lines("PYTHON_FAILURES")

services = {}
for i, name in enumerate(names):
    try:
        rc = int(restarts[i]) if i < len(restarts) else -1
    except (ValueError, IndexError):
        rc = -1
    services[name] = {
        "state":        states[i]   if i < len(states)   else "missing",
        "health":       healths[i]  if i < len(healths)  else "none",
        "restartCount": rc,
        "image":        images[i]   if i < len(images)   else "unknown",
        "startedAt":    starteds[i] if i < len(starteds) else "unknown",
    }

def number(value):
    return int(value) if value.isdigit() else None

memory = {}
for row in lines("PYTHON_MEMORY"):
    name, peak, current, limit, source = (row.split("|") + [""] * 5)[:5]
    memory[name] = {
        "peakBytes":    number(peak),
        "currentBytes": number(current),
        "limitBytes":   number(limit),
        "source":       source or "unavailable",
    }

result = {
    "checkedAt": os.environ["PYTHON_CHECKED_AT"],
    "verdict":   os.environ["PYTHON_VERDICT"],
    "services":  services,
    "failures":  failures,
    "memory":    memory,
}

output = json.dumps(result, indent=2)
print(output)

out_file = os.environ["PYTHON_OUTPUT_FILE"]
with open(out_file, "w") as fh:
    fh.write(output + "\n")

print(f"\nJSON written to {out_file}", file=sys.stderr)
PYEOF

# ── exit code reflects verdict ────────────────────────────────────────────────
if [[ "$VERDICT" != "PASS" ]]; then
  exit 1
fi
