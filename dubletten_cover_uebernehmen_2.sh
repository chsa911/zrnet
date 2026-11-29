#!/usr/bin/env bash
# Cover der doppelten Lagereinträge (Runde 2) auf das registrierte Buch übernehmen.
# Auf dem SERVER ausführen (kopiert nur, löscht nichts, überschreibt kein vorhandenes Cover):
#   ssh root@46.224.178.235 'bash -s' < dubletten_cover_uebernehmen_2.sh
# VORHER: die "take ..."-Zeilen aus der Spalte cover_zeile des Probelaufs von
#         buecher_lager_dubletten_entfernen_2.sql unten zwischen den Markierungen einfügen.
# DANACH: buecher_lager_dubletten_entfernen_2.sql echt (COMMIT) laufen lassen.
set -u
C="${COVERS_DIR:-/srv/zrnet/uploads/covers}"
[ -d "$C" ] || { echo "Cover-Ordner $C nicht gefunden"; exit 1; }
kopiert=0; vorhanden=0; ohne=0
has_cover(){ [ -f "$C/normalized/$1.jpg" ] || [ -f "$C/$1.jpg" ]; }
take(){ # $1=Lagereintrag $2=registriertes Buch $3=Titel
  if has_cover "$2"; then vorhanden=$((vorhanden+1)); return; fi
  for d in normalized .; do
    if [ -f "$C/$d/$1.jpg" ]; then
      [ -e "$C/$d/$2.jpg" ] || cp "$C/$d/$1.jpg" "$C/$d/$2.jpg"
      [ -f "$C/$d/$1-home.jpg" ] && [ ! -e "$C/$d/$2-home.jpg" ] && cp "$C/$d/$1-home.jpg" "$C/$d/$2-home.jpg"
      echo "Cover übernommen: $3"; kopiert=$((kopiert+1)); return
    fi
  done
  ohne=$((ohne+1))
}

# ---- take-Zeilen hier einfügen ------------------------------------------

# ---- Ende take-Zeilen ---------------------------------------------------

echo "Übernommen: $kopiert | registriertes Buch hatte schon ein Cover: $vorhanden | kein Cover beim Lagereintrag: $ohne"
