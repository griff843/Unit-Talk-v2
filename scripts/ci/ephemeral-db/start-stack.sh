#!/usr/bin/env bash
# WORK-2026120704 — start the disposable Supabase stack, retrying image-pull
# rate limits (public registry "Rate exceeded"), which are infrastructure noise
# rather than a result. A migration failure is NOT retried: it fails the step.
set -euo pipefail
start=$(date +%s)
for attempt in 1 2 3; do
  if out=$(supabase start -x "${SUPABASE_START_EXCLUDE:?}" 2>&1); then
    echo "$out" | grep -v -i "key\|secret\|jwt" || true
    echo "::notice title=ephemeral-db::stack up and migrated in $(( $(date +%s) - start ))s (attempt $attempt)"
    exit 0
  fi
  echo "$out" | tail -30
  if ! echo "$out" | grep -qiE "rate exceeded|toomanyrequests|429|timeout|i/o timeout|connection reset"; then
    echo "::error title=ephemeral-db::supabase start failed (not a registry rate limit; not retried)"
    exit 1
  fi
  supabase stop --no-backup >/dev/null 2>&1 || true
  sleep $(( attempt * 30 ))
done
echo "::error title=ephemeral-db::supabase start failed after 3 attempts (registry rate limit)"
exit 1
