#!/usr/bin/env bash
# WORK-2026120704 — start the disposable Supabase stack, retrying image-pull
# rate limits (public registry "Rate exceeded") and a taken port, which are
# infrastructure noise rather than a result. A migration failure is NOT retried:
# it fails the step.
set -euo pipefail
# The stack's ports (supabase/config.toml) sit in the range Linux hands out to
# outgoing connections, such as the image pulls just before the database starts.
# Keep that range off them, or the database now and then finds its port taken.
if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  sudo sysctl -w net.ipv4.ip_local_reserved_ports=54320-54329
fi
start=$(date +%s)
for attempt in 1 2 3; do
  if out=$(supabase start -x "${SUPABASE_START_EXCLUDE:?}" 2>&1); then
    echo "$out" | grep -v -i "key\|secret\|jwt" || true
    echo "::notice title=ephemeral-db::stack up and migrated in $(( $(date +%s) - start ))s (attempt $attempt)"
    exit 0
  fi
  echo "$out" | tail -30
  if ! echo "$out" | grep -qiE "rate exceeded|toomanyrequests|429|timeout|i/o timeout|connection reset|address already in use"; then
    echo "::error title=ephemeral-db::supabase start failed (not a registry rate limit or a taken port; not retried)"
    exit 1
  fi
  supabase stop --no-backup >/dev/null 2>&1 || true
  sleep $(( attempt * 30 ))
done
echo "::error title=ephemeral-db::supabase start failed after 3 attempts (registry rate limit or a taken port)"
exit 1
