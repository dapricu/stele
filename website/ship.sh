#!/bin/sh
# Send the site to the server and restart it there (/srv/stele). From Git Bash, at the repository root:
#   STELE_SERVER=user@host sh website/ship.sh
# SSH key: STELE_SSH_KEY, or whatever your SSH configuration says. First time only: see website/README.md.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
: "${STELE_SERVER:?set STELE_SERVER=user@host}"
s() { ssh ${STELE_SSH_KEY:+-i "$STELE_SSH_KEY"} -o BatchMode=yes "$STELE_SERVER" "$@"; }
tar -C "$HERE" -czf - Caddyfile Dockerfile compose.yml site |
  s "rm -rf /srv/stele/website && mkdir -p /srv/stele/website && tar -xzf - -C /srv/stele/website && mv /srv/stele/website/compose.yml /srv/stele/compose.yml"
s "cd /srv/stele && docker compose up -d --build && sleep 3 && docker compose ps --format '{{.Name}}\t{{.Status}}'"
