#!/usr/bin/env bash
# Prints the commit of the newest deploy.yml run that succeeded, promoted to production,
# and carries an approval for the production environment. Exits 1 when there is none or
# GitHub can't be read: the job must stop rather than run an unknown version.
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

runs=$(read_api "$repo/actions/workflows/deploy.yml/runs?status=success&event=workflow_dispatch&per_page=20") ||
  stop "GitHub did not return the list of deployments."
candidates=$(jq -r '.workflow_runs | sort_by(.created_at) | reverse | .[] | "\(.id) \(.head_sha)"' <<<"$runs") ||
  stop "The list of deployments could not be read."

while read -r id sha; do
  [ -n "$id" ] || continue
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || stop "Deployment $id has no usable commit id."

  jobs=$(read_api "$repo/actions/runs/$id/jobs?per_page=100") || stop "The jobs of deployment $id could not be read."
  jq -e 'any(.jobs[]; .name == "Promote production" and .conclusion == "success")' <<<"$jobs" >/dev/null || continue

  approvals=$(read_api "$repo/actions/runs/$id/approvals") || stop "The approval of deployment $id could not be read."
  jq -e 'any(.[]; .state == "approved" and any(.environments[]; .name == "production"))' <<<"$approvals" >/dev/null || continue

  echo "sha=$sha" >> "${GITHUB_OUTPUT:?}"
  echo "Running the version deployed by run $id: $sha"
  exit 0
done <<<"$candidates"

stop "None of the last 20 successful deployments was approved for production."
