#!/usr/bin/env bash
# WORK-2026120704 — write local.env for the disposable Supabase stack on this runner.
# Every value comes from `supabase status` of the local stack; nothing here can
# name staging or production. ephemeral-proof.ts `assert` re-checks loopback.
set -euo pipefail
status=$(supabase status -o env)
get() { printf '%s\n' "$status" | sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}$/\1/p" | head -1; }
api_url=$(get API_URL)
db_url=$(get DB_URL)
service_key=$(get SERVICE_ROLE_KEY); [ -n "$service_key" ] || service_key=$(get SECRET_KEY)
anon_key=$(get ANON_KEY); [ -n "$anon_key" ] || anon_key=$(get PUBLISHABLE_KEY)
for v in api_url db_url service_key anon_key; do
  [ -n "${!v}" ] || { echo "::error::supabase status did not report $v"; exit 1; }
done
case "$api_url" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "::error::API_URL is not loopback: $api_url"; exit 1;; esac
umask 077
{
  echo "NODE_ENV=test"
  echo "UNIT_TALK_APP_ENV=test"
  echo "UNIT_TALK_ACTIVE_WORKSPACE=ephemeral-ci"
  echo "UNIT_TALK_LEGACY_WORKSPACE=ephemeral-ci"
  echo "LINEAR_TEAM_ID=ephemeral-ci"
  echo "LINEAR_TEAM_KEY=UTV2"
  echo "LINEAR_TEAM_NAME=ephemeral-ci"
  echo "UNIT_TALK_API_RUNTIME_MODE=fail_open"
  echo "UNIT_TALK_JWT_SECRET=ephemeral-ci-not-a-secret"
  echo "UNIT_TALK_DB_PROOF_TARGET=ephemeral-loopback"
  echo "SUPABASE_URL=${api_url}"
  echo "SUPABASE_ANON_KEY=${anon_key}"
  echo "SUPABASE_SERVICE_ROLE_KEY=${service_key}"
  echo "SUPABASE_DB_URL=${db_url}"
} > local.env
echo "local.env written for ${api_url} (keys redacted)"
