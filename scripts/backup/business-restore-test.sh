#!/usr/bin/env bash
# Usage: business-restore-test.sh <dump-....sql.gz.gpg> <private-key.asc>      (needs gpg and Docker)
# Decrypts a downloaded backup, restores it into a throwaway PostgreSQL with no network, checks it against
# the fingerprints inside it, and deletes everything it made. Needs no production access.
set -euo pipefail
umask 077
[ $# -eq 2 ] && [ -f "$1" ] && [ -f "$2" ] || { echo "usage: $0 <dump-....sql.gz.gpg> <private-key.asc>" >&2; exit 64; }
HERE=$(cd "$(dirname "$0")" && pwd); W=$(mktemp -d)
trap 'gpgconf --homedir "$W/key" --kill gpg-agent 2>/dev/null || true; rm -rf "$W"' EXIT
mkdir "$W/key"
gpg --homedir "$W/key" --batch --quiet --import "$2"
gpg --homedir "$W/key" --batch --quiet --decrypt --output "$W/business.sql.gz" "$1"
# Sent through a pipe, so no folder has to be shared with the container.
docker run --rm -i --network none --user 999:999 --volume "$HERE:/scripts:ro" postgres:17 \
  bash -c 'umask 077; cat > /tmp/business.sql.gz && bash /scripts/business-restore.sh /tmp/business.sql.gz --throwaway' < "$W/business.sql.gz"
