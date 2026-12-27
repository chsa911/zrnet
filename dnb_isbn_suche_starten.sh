#!/usr/bin/env bash
# Sucht für die 114 Bücher mit entfernter falscher ISBN (isbn_entfernt_20261227) die richtige, dauert rund 5 Minuten.
# Schreibt nur in die Tabelle dnb_pruefung, an den Büchern ändert sich nichts. Neustart setzt fort.
#   Start: ssh root@46.224.178.235 "cd /srv/zrnet && git fetch -q origin && git show origin/master:dnb_isbn_suche_starten.sh | bash"
set -eu
C="${API_CONTAINER:-zrnet-api-1}"
if docker exec "$C" pgrep -f scripts/dnbPruefung.js >/dev/null 2>&1; then echo "Es läuft schon eine DNB-Prüfung. Bitte später starten."; exit 0; fi
git show origin/master:backend/scripts/dnbPruefung.js | docker exec -i "$C" sh -c 'cat > /app/scripts/dnbPruefung.js'
docker exec -e NODE_NO_WARNINGS=1 "$C" node /app/scripts/dnbPruefung.js --nur isbn_neu </dev/null
