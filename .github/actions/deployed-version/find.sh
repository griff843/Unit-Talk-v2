#!/usr/bin/env bash
# Reports the commit that was promoted to production last, with an approval for the
# production environment. Exits 1 when there is none or GitHub can't be read: the job must
# stop rather than run an unknown version.
#
# What counts is when the promotion finished. A rerun of an older run replaces production
# too, and a run whose later smoke test failed has still changed it.
set -euo pipefail

repo="repos/${GITHUB_REPOSITORY:?}"
retry_delay="${DEPLOYED_VERSION_RETRY_SECONDS:-5}"

stop() {
  echo "::error title=Deployed version unknown::$1 The job stopped. It does not fall back to main." >&2
  exit 1
}

# GitHub's API fails now and then, and one of these jobs runs every five minutes.
read_api() {
  local attempt
  for attempt in 1 2 3; do
    if gh api "$@"; then return 0; fi
    if [ "$attempt" -lt 3 ]; then sleep "$retry_delay"; fi
  done
  return 1
}

runs=$(read_api "$repo/actions/workflows/deploy.yml/runs?event=workflow_dispatch&per_page=100") ||
  stop "GitHub did not return the list of deployments."
candidates=$(jq -r '.workflow_runs | sort_by(.updated_at) | reverse | .[] | "\(.id) \(.head_sha) \(.updated_at)"' <<<"$runs") ||
  stop "The list of deployments could not be read."

best_sha=''
best_run=''
best_time=''
while read -r id sha updated; do
  [ -n "$id" ] || continue
  # A run can't have promoted after its last update, so no later line can beat this one.
  if [ -n "$best_time" ] && [[ ! "$updated" > "$best_time" ]]; then break; fi

  jobs=$(read_api "$repo/actions/runs/$id/jobs?filter=all&per_page=100") || stop "The jobs of deployment $id could not be read."
  promoted=$(jq -r '[.jobs[] | select(.name == "Promote production" and .conclusion == "success") | .completed_at] | max // empty' <<<"$jobs") ||
    stop "The jobs of deployment $id could not be read."
  [ -n "$promoted" ] || continue
  if [ -n "$best_time" ] && [[ ! "$promoted" > "$best_time" ]]; then continue; fi

  approvals=$(read_api "$repo/actions/runs/$id/approvals") || stop "The approval of deployment $id could not be read."
  jq -e 'any(.[]; .state == "approved" and any(.environments[]; .name == "production"))' <<<"$approvals" >/dev/null || continue

  best_sha=$sha
  best_run=$id
  best_time=$promoted
done <<<"$candidates"

[ -n "$best_run" ] || stop "No deployment that was approved for production and promoted was found."
[[ "$best_sha" =~ ^[0-9a-f]{40}$ ]] || stop "Deployment $best_run has no usable commit id."
echo "sha=$best_sha" >> "${GITHUB_OUTPUT:?}"
echo "Running the version promoted to production at $best_time by run $best_run: $best_sha"
