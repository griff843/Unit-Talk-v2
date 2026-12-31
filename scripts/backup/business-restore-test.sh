#!/usr/bin/env bash
# Usage: business-restore-test.sh <dump-....sql.gz.gpg> <private-key.asc> [--into-new-project]   (needs gpg and Docker)
# Decrypts a downloaded backup, restores it into a throwaway PostgreSQL with no network, checks it against
# the fingerprints inside it, and deletes every decrypted copy it made. Needs no production access.
#
# For a real recovery, export RESTORE_TARGET_URL and add --into-new-project: it restores into that empty database.
set -euo pipefail
umask 077
usage() { echo "usage: $0 <dump-....sql.gz.gpg> <private-key.asc> [--into-new-project]" >&2; exit 64; }
[ $# -ge 2 ] && [ $# -le 3 ] && [ -f "$1" ] && [ -f "$2" ] || usage
# Both or neither, so a leftover variable can't turn a routine test into a real restore.
if [ $# -eq 3 ]; then
  [ "$3" = --into-new-project ] || usage
  [ -n "${RESTORE_TARGET_URL:-}" ] || { echo "ERROR: --into-new-project needs RESTORE_TARGET_URL" >&2; exit 64; }
  echo "Restoring into the database in RESTORE_TARGET_URL."
elif [ -n "${RESTORE_TARGET_URL:-}" ]; then
  echo "ERROR: RESTORE_TARGET_URL is set. Unset it for a test, or add --into-new-project for a real recovery." >&2; exit 64
else
  echo "Test only: restoring into a throwaway database."
fi
HERE=$(cd "$(dirname "$0")" && pwd); . "$HERE/business-scope.sh"; W=$(mktemp -d)
trap 'gpgconf --homedir "$W/key" --kill gpg-agent 2>/dev/null || true; rm -rf "$W"' EXIT
mkdir "$W/key"
gpg --homedir "$W/key" --batch --quiet --import "$2"
gpg --homedir "$W/key" --batch --quiet --decrypt --output "$W/business.sql.gz" "$1"

MODE=--throwaway; DOCKER=(--network none)
if [ $# -eq 3 ]; then MODE=; DOCKER=(--env RESTORE_TARGET_URL); fi
# Git Bash would rewrite the container's paths.
if command -v cygpath >/dev/null; then HERE=$(cygpath -m "$HERE"); export MSYS_NO_PATHCONV=1; fi
# Sent through a pipe, so no folder with decrypted data has to be shared with the container.
docker run --rm -i "${DOCKER[@]}" --env SHOW_ERRORS --user 999:999 --volume "$HERE:/scripts:ro" "$POSTGRES_IMAGE" \
  bash -c "umask 077; cat > /tmp/business.sql.gz && bash /scripts/business-restore.sh /tmp/business.sql.gz $MODE" < "$W/business.sql.gz"
