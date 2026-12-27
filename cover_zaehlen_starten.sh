#!/usr/bin/env bash
# Zählt Bücher ohne Cover-Foto (backend/scripts/coverZaehlen.js), dauert rund 1 Minute. Nur lesend, ändert nichts.
#   Start: ssh root@46.224.178.235 "cd /srv/zrnet && git fetch -q origin && git show origin/master:cover_zaehlen_starten.sh | bash"
set -eu
C="${API_CONTAINER:-zrnet-api-1}"
git show origin/master:backend/scripts/coverZaehlen.js | docker exec -i "$C" sh -c 'cat > /app/scripts/coverZaehlen.js'
docker exec -e NODE_NO_WARNINGS=1 "$C" node /app/scripts/coverZaehlen.js </dev/null
