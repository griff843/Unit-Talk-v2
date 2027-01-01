#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=false
RECONCILE=""
IDLE=false
# UTV2-1922: default false, so a rollback invoked without this flag emits the
# byte-identical compose commands it always has.
COMMAND_CENTER=false
TAG=""
HOST="${UNIT_TALK_DEPLOY_HOST:-}"
USER="${UNIT_TALK_DEPLOY_USER:-}"
DEPLOY_PATH="${UNIT_TALK_DEPLOY_PATH:-}"

usage() {
  cat <<'USAGE'
Recovery only: deploy/rollback.sh --reconcile-writer RUN-ATTEMPT --confirmed-idle --host HOST --user USER --path PATH
After independently confirming all remote writers stopped, release only that completed
Deploy attempt. This leaves snapshots and the in-flight marker intact. Retry the full
workflow from canary or invoke a separately authorized rollback.

Usage: deploy/rollback.sh --tag <image-tag> [--host <host>] [--user <user>] [--path <remote-path>] [--command-center] [--dry-run]

--command-center selects the `command-center` compose profile, so a rollback to
a release that ran the Command Center brings it back. Without it the profile is
not selected and the surface stays down, which is the correct default.

Rolls the docker-compose deployment back to a known image tag. In --dry-run mode,
the script validates arguments and prints the remote rollback command without
opening an SSH connection.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --reconcile-writer)
      RECONCILE="${2:?missing run-attempt}"
      shift 2
      ;;
    --confirmed-idle)
      IDLE=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --command-center)
      COMMAND_CENTER=true
      shift
      ;;
    --tag)
      TAG="${2:-}"
      shift 2
      ;;
    --host)
      HOST="${2:-}"
      shift 2
      ;;
    --user)
      USER="${2:-}"
      shift 2
      ;;
    --path)
      DEPLOY_PATH="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "$RECONCILE" || "$IDLE" == true ]]; then
  [[ "$RECONCILE" =~ ^[1-9][0-9]*-[1-9][0-9]*$ && "$IDLE" == true &&
     -z "$TAG" && "$COMMAND_CENTER" == false && "$DRY_RUN" == false &&
     -n "$HOST" && -n "$USER" && "$DEPLOY_PATH" =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 2
  run=${RECONCILE%-*}
  attempt=${RECONCILE#*-}
  # Never infer abandonment from age. Check the exact workflow attempt.
  gh api "repos/griff843/Unit-Talk-v2/actions/runs/$run/attempts/$attempt" |
    jq -e --arg owner "$RECONCILE" '
      .path == ".github/workflows/deploy.yml" and .status == "completed" and
      ((.id|tostring) + "-" + (.run_attempt|tostring)) == $owner' >/dev/null
  ssh "$USER@$HOST" "bash -s -- '$DEPLOY_PATH' '$RECONCILE'" <<'RECOVER'
set -eu
cd "$1"
exec 9<.unit-talk-writer.lock
flock -n 9
test -f .unit-talk-full-writer
test "$(cat .unit-talk-full-writer)" = "$2"
rm .unit-talk-full-writer
RECOVER
  exit 0
fi

if [ -z "$TAG" ]; then
  echo "Rollback tag is required. Pass --tag <image-tag>." >&2
  exit 2
fi

if [ "$DRY_RUN" = false ]; then
  if [ -z "$HOST" ] || [ -z "$USER" ] || [ -z "$DEPLOY_PATH" ]; then
    echo "Rollback requires --host, --user, and --path unless --dry-run is set." >&2
    exit 2
  fi
fi

# UTV2-1922: the profile is selected through COMPOSE_PROFILES rather than a
# `--profile` flag spliced into the command. Two consumers make that the right
# shape rather than a stylistic choice:
#   * scripts/deploy-check.ts asserts two literal strings in this file -- the
#     full activation command and `UNIT_TALK_IMAGE_TAG='$TAG'` -- and a flag
#     spliced into the middle of the command breaks the first one silently;
#   * deploy-config-rollback.test.ts scans this file as TEXT and requires the
#     restore loop to appear before the first activation command. Branching into
#     two literal command forms up here -- or even naming that command in a
#     comment above the loop -- puts one on the wrong side of that line.
# An empty COMPOSE_PROFILES selects no profile, which is the pre-UTV2-1922
# behaviour byte for byte.
#
# UTV2-1922 (PM CHANGES_REQUIRED, defect 2): --command-center is now operator
# INTENT, not the decision. The decision is made remotely, from the target
# release's own restored configuration -- see the profile block inside the
# remote script below.

writer_id="${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-0}"
[[ "$writer_id" =~ ^[0-9]+-[0-9]+$ ]] || exit 2
REMOTE_COMMAND=$(cat <<EOF
set -eu
cd '$DEPLOY_PATH'
(umask 022 && set -C && : > .unit-talk-writer.lock) 2>/dev/null || test -f .unit-talk-writer.lock
exec 9<.unit-talk-writer.lock
flock -n 9
test ! -e .cc-release || test -x .cc-release || exit 1
test ! -e .cc-release/pending.json && test ! -e .cc-release/current.json || exit 1
if [ -e .unit-talk-full-writer ]; then
  test "\$(cat .unit-talk-full-writer)" = '$writer_id' || exit 1
fi
if [ -f .unit-talk-release ]; then cp .unit-talk-release .unit-talk-release.failed; fi
# UTV2-1922: .env.edge carries the three hostnames Caddy needs to parse its own
# config, so a rollback that skipped it restored an edge configured by the
# release it was rolling away from.
for f in .env.production .env.web .env.smart-form .env.edge; do
  if [ -f "\$f.$TAG" ]; then
    cp -p "\$f.$TAG" "\$f"
    chmod 600 "\$f"
    echo "restored \$f from configuration snapshot $TAG"
  else
    echo "WARNING: no configuration snapshot for $TAG at \$f.$TAG - code rolled back, configuration did not" >&2
  fi
done
# WORK-2026121520: a rollback always leaves provider ingestion off. The restored
# file may have it on, and the target image may predate the SGO usage limits. No
# exception for active mode. Every other line is kept as restored. If the edit
# cannot be proven, the API and worker must still come back, so the ingestor
# alone is left out of the activation below.
INGESTION_OFF=false
if [ -f .env.production ]; then
  if cp -p .env.production .env.production.ingestion-off \\
     && sed -E 's/^([[:space:]]*(export[[:space:]]+)?)UNIT_TALK_INGESTOR_AUTORUN[[:space:]]*=.*\$/\1UNIT_TALK_INGESTOR_AUTORUN=false/' .env.production > .env.production.ingestion-off \\
     && { grep -Eq '^[[:space:]]*(export[[:space:]]+)?UNIT_TALK_INGESTOR_AUTORUN=false\$' .env.production.ingestion-off \\
          || printf '\nUNIT_TALK_INGESTOR_AUTORUN=false\n' >> .env.production.ingestion-off; } \\
     && chmod 600 .env.production.ingestion-off \\
     && mv -f .env.production.ingestion-off .env.production \\
     && grep -Eq '^[[:space:]]*(export[[:space:]]+)?UNIT_TALK_INGESTOR_AUTORUN=false\$' .env.production; then
    INGESTION_OFF=true
  else
    rm -f .env.production.ingestion-off || true
  fi
fi
if [ "\$INGESTION_OFF" = true ]; then
  echo 'provider ingestion is OFF after this rollback (UNIT_TALK_INGESTOR_AUTORUN=false). Now set the GitHub variable UNIT_TALK_SGO_INGESTION_ENABLED to false, or the next deploy turns ingestion back on.'
else
  echo 'WARNING: could not set UNIT_TALK_INGESTOR_AUTORUN=false - the ingestor is stopped and will NOT be started by this rollback. Every other service starts. Now set the GitHub variable UNIT_TALK_SGO_INGESTION_ENABLED to false, or the next deploy turns ingestion back on.' >&2
fi
# WORK-2026121566: a rollback also leaves the worker's pick cards and game
# threads off. The restored file may have them on after Griff turned them off.
# This edit is separate from the ingestion edit above: either can fail alone.
# Every line that sets one is changed, and a missing one is added; every other
# line stays as restored. If the result cannot be proven, the file is left as
# restored and every service still starts. Picks still post as text.
_switches_proven() {
  for _s in UNIT_TALK_PICK_CARDS_ENABLED UNIT_TALK_GAME_THREADS_ENABLED; do
    grep -Eq "^[[:space:]]*(export[[:space:]]+)?\${_s}=false\\\$" "\$1" || return 1
    if grep -E "^[[:space:]]*(export[[:space:]]+)?\${_s}[[:space:]]*=" "\$1" | grep -Evq "^[[:space:]]*(export[[:space:]]+)?\${_s}=false\\\$"; then return 1; fi
  done
}
_add_missing_switches() {
  for _s in UNIT_TALK_PICK_CARDS_ENABLED UNIT_TALK_GAME_THREADS_ENABLED; do
    if ! grep -Eq "^[[:space:]]*(export[[:space:]]+)?\${_s}=false\\\$" "\$1"; then
      if [ -s "\$1" ] && [ -n "\$(tail -c1 "\$1")" ]; then printf '\n' >> "\$1"; fi
      printf '%s=false\n' "\$_s" >> "\$1"
    fi
  done
}
SWITCHES_OFF=false
if [ -f .env.production ]; then
  if cp -p .env.production .env.production.switches-off \\
     && sed -E -e 's/^([[:space:]]*(export[[:space:]]+)?)UNIT_TALK_PICK_CARDS_ENABLED[[:space:]]*=.*\$/\1UNIT_TALK_PICK_CARDS_ENABLED=false/' \\
               -e 's/^([[:space:]]*(export[[:space:]]+)?)UNIT_TALK_GAME_THREADS_ENABLED[[:space:]]*=.*\$/\1UNIT_TALK_GAME_THREADS_ENABLED=false/' \\
               .env.production > .env.production.switches-off \\
     && _add_missing_switches .env.production.switches-off \\
     && chmod 600 .env.production.switches-off \\
     && _switches_proven .env.production.switches-off \\
     && mv -f .env.production.switches-off .env.production; then
    SWITCHES_OFF=true
  else
    rm -f .env.production.switches-off || true
  fi
fi
if [ "\$SWITCHES_OFF" = true ]; then
  echo 'pick cards and game threads are OFF after this rollback (UNIT_TALK_PICK_CARDS_ENABLED=false, UNIT_TALK_GAME_THREADS_ENABLED=false). Now set the GitHub variables UNIT_TALK_PICK_CARDS_ENABLED and UNIT_TALK_GAME_THREADS_ENABLED to false, or the next deploy turns them back on.'
else
  echo 'WARNING: could not set UNIT_TALK_PICK_CARDS_ENABLED=false and UNIT_TALK_GAME_THREADS_ENABLED=false - the configuration is left as restored, so pick cards or game threads may be ON. Every service still starts. Set the GitHub variables UNIT_TALK_PICK_CARDS_ENABLED and UNIT_TALK_GAME_THREADS_ENABLED to false and deploy again to turn them off.' >&2
fi
# UTV2-1922: .env.command-center is restored the same way, but its ABSENCE
# means something the other files' absence does not. Rolling back to a release
# that did not run the Command Center must leave no Command Center
# configuration behind: a stale 0600 file holding the service-role key and an
# operator credential would otherwise survive the rollback and sit waiting for
# the next profile selection.
if [ -f ".env.command-center.$TAG" ]; then
  cp -p ".env.command-center.$TAG" .env.command-center
  chmod 600 .env.command-center
  echo "restored .env.command-center from configuration snapshot $TAG"
else
  rm -f .env.command-center
  echo "no .env.command-center snapshot for $TAG - removed any stale Command Center configuration"
fi
# UTV2-1922 (PM CHANGES_REQUIRED, defect 2): select the profile from the TARGET
# release's own configuration, never from the operator's flag alone. The block
# above has just made .env.command-center exist if and only if this tag has a
# snapshot of it, so its presence is the capability test. Selecting
# \`command-center\` without it would make compose refuse to resolve the env_file
# it interpolates -- reintroducing, on the recovery path, the exact class of
# failure this lane exists to prevent, at the moment the edge is least able to
# absorb it.
ROLLBACK_PROFILES=''
if [ '$COMMAND_CENTER' = true ]; then
  if [ -f .env.command-center ]; then
    ROLLBACK_PROFILES='command-center'
    echo 'command-center profile selected: $TAG has a Command Center configuration snapshot'
  else
    echo 'WARNING: --command-center was requested, but $TAG has no .env.command-center snapshot - the profile is NOT selected and the rollback proceeds without the Command Center' >&2
  fi
fi
# Public Command Center edge (Google sign-in gate). Same rule: the target
# release's own snapshot decides. Without a gate configuration the Caddy site is
# removed too, so the hostname is not left pointing at a missing gate.
# The gate env, the allow-list and the Caddy site are one configuration: all
# three are restored together from the target's snapshots, or all three are
# removed, so the hostname and access policy are those of the target release.
if [ -f ".env.command-center-auth.$TAG" ] \
   && [ -f "command-center-auth/allowed-emails.txt.$TAG" ] \
   && [ -f "caddy-sites/command-center.caddy.$TAG" ]; then
  mkdir -p command-center-auth caddy-sites
  cp -p ".env.command-center-auth.$TAG" .env.command-center-auth
  chmod 600 .env.command-center-auth
  # The running gate watches this file and restarts if it can't read it, so the
  # readable copy is moved into place whole.
  cp -p "command-center-auth/allowed-emails.txt.$TAG" command-center-auth/.allowed-emails.restore
  chmod 644 command-center-auth/.allowed-emails.restore
  mv -f command-center-auth/.allowed-emails.restore command-center-auth/allowed-emails.txt
  cp -p "caddy-sites/command-center.caddy.$TAG" caddy-sites/command-center.caddy
  chmod 644 caddy-sites/command-center.caddy
  echo "restored the public Command Center edge (gate env, allow-list, site) from configuration snapshot $TAG"
else
  rm -f .env.command-center-auth command-center-auth/allowed-emails.txt caddy-sites/command-center.caddy
  echo "no complete public Command Center edge snapshot for $TAG - public edge removed"
fi
if [ "\$ROLLBACK_PROFILES" = 'command-center' ] && [ -f .env.command-center-auth ] && [ -f caddy-sites/command-center.caddy ]; then
  ROLLBACK_PROFILES='command-center,command-center-public'
  echo 'command-center-public profile selected: $TAG ran the public Command Center edge'
fi
# The server's registry login is a deploy's own token and expires soon after that
# deploy. A rollback run by hand would be refused here, with the configuration
# already restored and the old containers still up. Recent releases' images stay
# on the server, so only a missing one is pulled.
COMPOSE_PROFILES="\$ROLLBACK_PROFILES" UNIT_TALK_IMAGE_TAG='$TAG' docker compose pull --policy missing
ROLLBACK_SERVICES=''
if [ "\$INGESTION_OFF" != true ]; then
  # Naming the services starts all of them except the ingestor. If the list cannot
  # be read, scale it to zero instead; never hold back the API or worker.
  COMPOSE_PROFILES="\$ROLLBACK_PROFILES" UNIT_TALK_IMAGE_TAG='$TAG' docker compose stop ingestor || true
  COMPOSE_PROFILES="\$ROLLBACK_PROFILES" UNIT_TALK_IMAGE_TAG='$TAG' docker compose rm -f ingestor || true
  ROLLBACK_SERVICES=\$(COMPOSE_PROFILES="\$ROLLBACK_PROFILES" UNIT_TALK_IMAGE_TAG='$TAG' docker compose config --services | grep -vx ingestor | tr '\n' ' ') || ROLLBACK_SERVICES=''
  [ -n "\$ROLLBACK_SERVICES" ] || ROLLBACK_SERVICES='--scale ingestor=0'
fi
COMPOSE_PROFILES="\$ROLLBACK_PROFILES" UNIT_TALK_IMAGE_TAG='$TAG' docker compose up -d --remove-orphans \$ROLLBACK_SERVICES
# Caddy reads its configuration only at start; pick up the site set above.
# A failed reload is a failed rollback, not a warning: \`caddy reload\` is atomic,
# so on failure Caddy keeps serving the PREVIOUS release's hostname and access
# policy (gate, allow-list) while the containers already run the target. The
# release record below must not claim a rollback the edge has not taken, so the
# script stops here, before .unit-talk-release is touched, and exits non-zero.
# It goes through \`docker compose exec\` (caddy is a compose service) so it
# resolves the same project and profiles as the activation above.
COMPOSE_PROFILES="\$ROLLBACK_PROFILES" UNIT_TALK_IMAGE_TAG='$TAG' docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || { echo 'ERROR: caddy reload failed - the edge may still serve the previous release access configuration. Rollback to $TAG is NOT recorded in .unit-talk-release; fix the Caddy configuration and rerun the rollback.' >&2; exit 1; }
echo 'caddy configuration reloaded'
# UTV2-1922: the release record is advanced only after the rollback has
# actually activated. It used to be the FIRST thing written, so a rollback that
# failed at \`docker compose up\` left the host naming a release it had not
# started -- the same false-advance that made the 2026-09-16 outage unreadable
# from the host's own metadata.
printf '%s\n' '$TAG' > .unit-talk-release
EOF
)

if [ "$DRY_RUN" = true ]; then
  echo "Rollback dry run passed for tag: $TAG"
  echo "$REMOTE_COMMAND"
  exit 0
fi

ssh "$USER@$HOST" "$REMOTE_COMMAND"
