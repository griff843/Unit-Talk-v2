#!/usr/bin/env bash
# Reports the commit that was promoted to production last, with an approval for the
# production environment. Exits 1 when there is none or GitHub can't be read: the job must
# stop rather than run an unknown version.
#
# What counts is the step that replaces the running containers, and when it finished. A
# rerun of an older run replaces them too, and a check that fails afterwards doesn't put the
# old ones back. The run's title names the version, because a deployment can be given an
# older one than the commit it was started from. Runs before that title used their own commit.
# If that step itself failed last, nobody can tell what is running: stop.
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
candidates=$(jq -r '.workflow_runs | sort_by(.updated_at) | reverse | .[]
  | (.display_title // "") as $title
  | "\(.id) \(if $title | startswith("Deploy ") then ($title[7:] | gsub("\\s"; "_")) else .head_sha end) \(.updated_at)"' <<<"$runs") ||
  stop "The list of deployments could not be read."

best_sha=''
best_run=''
best_time=''
best_result=''
activation='Promote all production containers'
while read -r id sha updated; do
  [ -n "$id" ] || continue
  # A run can't have promoted after its last update, so no later line can beat this one.
  if [ -n "$best_time" ] && [[ ! "$updated" > "$best_time" ]]; then break; fi

  jobs=$(read_api "$repo/actions/runs/$id/jobs?filter=all&per_page=100") || stop "The jobs of deployment $id could not be read."
  latest=$(jq -r --arg step "$activation" '
    [.jobs[] | select(.name == "Promote production") | .steps[]?
      | select(.name == $step and .conclusion != null and .conclusion != "skipped")]
    | max_by(.completed_at) // empty | "\(.completed_at) \(.conclusion)"' <<<"$jobs") ||
    stop "The jobs of deployment $id could not be read."
  [ -n "$latest" ] || continue
  read -r promoted result <<<"$latest"
  if [ -n "$best_time" ] && [[ ! "$promoted" > "$best_time" ]]; then continue; fi

  approvals=$(read_api "$repo/actions/runs/$id/approvals") || stop "The approval of deployment $id could not be read."
  jq -e 'any(.[]; .state == "approved" and any(.environments[]; .name == "production"))' <<<"$approvals" >/dev/null || continue

  best_sha=$sha
  best_run=$id
  best_time=$promoted
  best_result=$result
done <<<"$candidates"

[ -n "$best_run" ] || stop "No deployment that was approved for production and promoted was found."
[ "$best_result" = success ] || stop "The last promotion, in run $best_run, did not finish, so the running version is unknown."
[[ "$best_sha" =~ ^[0-9a-f]{40}$ ]] || stop "Deployment $best_run has no usable commit id."
echo "sha=$best_sha" >> "${GITHUB_OUTPUT:?}"
echo "Running the version promoted to production at $best_time by run $best_run: $best_sha"
