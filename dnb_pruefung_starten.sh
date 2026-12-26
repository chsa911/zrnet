#!/usr/bin/env bash
# Startet backend/scripts/dnbPruefung.js im Hintergrund im API-Container (ohne Deployment, läuft rund 2-3 Stunden).
# Schreibt nur in die Tabelle dnb_pruefung, an den Büchern ändert sich nichts. Neustart setzt fort.
#   Start: ssh root@46.224.178.235 "cd /srv/zrnet && git fetch -q origin && git show origin/master:dnb_pruefung_starten.sh | bash"
#   Stand: ssh root@46.224.178.235 "docker exec zrnet-api-1 tail -n 5 /tmp/dnb_pruefung.log"
set -eu
C="${API_CONTAINER:-zrnet-api-1}"
LOG=/tmp/dnb_pruefung.log
if docker exec "$C" pgrep -f scripts/dnbPruefung.js >/dev/null 2>&1; then
  echo "Läuft schon. Letzter Stand:"
  docker exec "$C" tail -n 5 "$LOG" </dev/null
  exit 0
fi
git show origin/master:backend/scripts/dnbPruefung.js | docker exec -i "$C" sh -c 'cat > /app/scripts/dnbPruefung.js'
docker exec -d "$C" sh -c "node /app/scripts/dnbPruefung.js >> $LOG 2>&1"
sleep 20
docker exec "$C" tail -n 5 "$LOG" </dev/null
if docker exec "$C" pgrep -f scripts/dnbPruefung.js >/dev/null 2>&1; then
  echo "Gestartet. Das Fenster kann geschlossen werden."
else
  echo "Läuft nicht (mehr) - siehe Meldung oben."
fi
