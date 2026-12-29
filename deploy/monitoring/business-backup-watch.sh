#!/usr/bin/env bash
# WORK-2026122991: run from cron every hour. Posts to Discord when the newest good business backup is older than
# 30 hours. It runs here, not in GitHub, because a backup that GitHub never starts cannot report itself.
# It asks GitHub's public API, so it needs no credential. If GitHub can't be read, the last known good run still ages.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${MONITORING_ENV_FILE:-$HERE/../.env.monitoring}"
STATE_DIR="${BACKUP_WATCH_STATE_DIR:-$HERE/../logs}"
RUNS_URL="${BACKUP_WATCH_RUNS_URL:-https://api.github.com/repos/griff843/Unit-Talk-v2/actions/workflows/business-backup.yml/runs?branch=main&status=success&per_page=30}"
MAX_AGE_HOURS=30 # a daily run, plus up to six hours for GitHub starting it late
COOLDOWN_SECONDS=21600

# shellcheck source=/dev/null
[[ -f "$ENV_FILE" ]] && source "$ENV_FILE"
WEBHOOK_URL="${DISCORD_OPS_WEBHOOK_URL:-}"
[[ -n "$WEBHOOK_URL" ]] || { echo "business-backup-watch: DISCORD_OPS_WEBHOOK_URL is not set, so it can't alert" >&2; exit 1; }

LAST_GOOD="$STATE_DIR/business-backup.last-good"
LAST_ALERT="$STATE_DIR/business-backup.last-alert"
number() { local n; n=$(cat "$1" 2>/dev/null || true); [[ "$n" =~ ^[0-9]+$ ]] && echo "$n" || echo 0; }
# A full disk must not stop the age check, so a failed save is only logged.
save() { { echo "$1" > "$2"; } 2>/dev/null || echo "business-backup-watch: could not save $2" >&2; }

now=$(date +%s)
good=$(number "$LAST_GOOD")
found=$(curl -sf --max-time 20 -H 'Accept: application/vnd.github+json' "$RUNS_URL" | python3 -c '
import json, sys
from datetime import datetime
# A pull request from a fork whose branch is called main is listed here too. It backs up nothing.
runs = [r for r in json.load(sys.stdin)["workflow_runs"]
        if r["event"] in ("schedule", "workflow_dispatch")
        and r["head_repository"]["full_name"].lower() == "griff843/unit-talk-v2"]
print(max((int(datetime.fromisoformat(r["run_started_at"].replace("Z", "+00:00")).timestamp()) for r in runs), default=0))
' 2>/dev/null) || found=""
note=""
if [[ -z "$found" ]]; then
  note=" GitHub could not be read just now."
elif (( found > good && found <= now + 300 )); then
  good=$found
  save "$good" "$LAST_GOOD"
fi

if (( good > 0 && now - good <= MAX_AGE_HOURS * 3600 )); then
  rm -f "$LAST_ALERT"
  exit 0
fi
(( now - $(number "$LAST_ALERT") >= COOLDOWN_SECONDS )) || exit 0

if (( good > 0 )); then
  age="The last good one started $(( (now - good) / 3600 )) hours ago."
else
  age="No good one is on record."
fi
payload="{\"content\":\"backup.r2.missed: Unit Talk's daily business backup is overdue. $age$note See BUSINESS_BACKUP_RUNBOOK.md.\"}"
curl -sf --max-time 10 -o /dev/null -H 'Content-Type: application/json' --data "$payload" "$WEBHOOK_URL"
save "$now" "$LAST_ALERT"
echo "$(date -u +%FT%TZ) alerted: $age$note"
