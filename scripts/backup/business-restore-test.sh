#!/usr/bin/env bash
# Usage: business-restore-test.sh <dump-....sql.gz.gpg> <private-key.asc>      (needs gpg and Docker)
# Decrypts a downloaded backup, restores it into a throwaway PostgreSQL with no network, checks it against
# the fingerprints inside it, and deletes every decrypted copy it made. Needs no production access.
#
# For a real recovery, export RESTORE_TARGET_URL first: it then restores into that empty database instead.
set -euo pipefail
umask 077
[ $# -eq 2 ] && [ -f "$1" ] && [ -f "$2" ] || { echo "usage: $0 <dump-....sql.gz.gpg> <private-key.asc>" >&2; exit 64; }
HERE=$(cd "$(dirname "$0")" && pwd); . "$HERE/business-scope.sh"; W=$(mktemp -d)
trap 'gpgconf --homedir "$W/key" --kill gpg-agent 2>/dev/null || true; rm -rf "$W"' EXIT
mkdir "$W/key"
gpg --homedir "$W/key" --batch --quiet --import "$2"
gpg --homedir "$W/key" --batch --quiet --decrypt --output "$W/business.sql.gz" "$1"

MODE=--throwaway; DOCKER=(--network none)
if [ -n "${RESTORE_TARGET_URL:-}" ]; then MODE=; DOCKER=(--env RESTORE_TARGET_URL); fi
# Git Bash would rewrite the container's paths.
if command -v cygpath >/dev/null; then HERE=$(cygpath -m "$HERE"); export MSYS_NO_PATHCONV=1; fi
# Sent through a pipe, so no folder with decrypted data has to be shared with the container.
docker run --rm -i "${DOCKER[@]}" --env SHOW_ERRORS --user 999:999 --volume "$HERE:/scripts:ro" "$POSTGRES_IMAGE" \
  bash -c "umask 077; cat > /tmp/business.sql.gz && bash /scripts/business-restore.sh /tmp/business.sql.gz $MODE" < "$W/business.sql.gz"
