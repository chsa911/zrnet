#!/usr/bin/env bash
# Duncan-Trilogie (06355143) trägt das Foto von "Alles erlaubt" (f48486bd). Berichtigung 26.12.2026:
#   1. alle betroffenen Dateien sichern
#   2. falsches Foto zu "Alles erlaubt" kopieren, aber nur, wenn dort noch keines liegt
#   3. richtiges Foto vom Lagereintrag (d49c5adb) bei der Duncan-Trilogie einsetzen
# Löscht nichts ohne Sicherung. Zweiter Start ändert nichts mehr.
#   ssh root@46.224.178.235 "cd /srv/zrnet && git fetch -q origin && git show origin/master:cover_duncan_trilogie_berichtigen.sh | bash"
set -eu
shopt -s nullglob
C="${COVERS_DIR:-/srv/zrnet/uploads/covers}"
B="${BACKUP_DIR:-/srv/zrnet-backups/cover-duncan-trilogie}"
LAGER=d49c5adb-66c8-4a8e-a52b-d2c9c200b299
DUNCAN=06355143-f6af-4532-9b15-e6df7affef95
ALLES=f48486bd-b0bf-4540-b1de-29563d750654
[ -d "$C" ] || { echo "Cover-Ordner $C nicht gefunden"; exit 1; }
[ -f "$C/normalized/$LAGER.jpg" ] || { echo "Abbruch: richtiges Foto (Lagereintrag) fehlt"; exit 1; }
if cmp -s "$C/normalized/$LAGER.jpg" "$C/normalized/$DUNCAN.jpg"; then echo "Schon erledigt: Duncan-Trilogie hat das richtige Foto."; exit 0; fi
[ -e "$B" ] && { echo "Abbruch: Sicherung $B gibt es schon, bitte melden"; exit 1; }

# 1. Sichern
mkdir -p "$B/normalized" "$B/raw"
for d in . normalized raw; do for f in "$C/$d/$DUNCAN".* "$C/$d/$DUNCAN"-home.*; do
  cp -p "$f" "$B/$d/"; cmp -s "$f" "$B/$d/${f##*/}"; done; done
echo "Gesichert nach $B: $(find "$B" -type f | wc -l) Dateien"

# 2. "Alles erlaubt"
if [ -f "$C/normalized/$ALLES.jpg" ] || [ -f "$C/$ALLES.jpg" ]; then echo "Alles erlaubt: hat schon ein eigenes Foto, unverändert"
else
  for d in . normalized raw; do for f in "$B/$d/$DUNCAN"*; do n="${f##*/}"; cp -p "$f" "$C/$d/$ALLES${n#"$DUNCAN"}"; done; done
  echo "Alles erlaubt: Foto übernommen"
fi

# 3. Duncan-Trilogie: alte Dateien ersetzen, normalized/$DUNCAN.jpg zuletzt
for d in . raw normalized; do
  for f in "$C/$d/$DUNCAN".* "$C/$d/$DUNCAN"-home.*; do rm -f "$f"; done
  for f in "$C/$d/$LAGER"-home.* "$C/$d/$LAGER".*; do n="${f##*/}"; cp "$f" "$C/$d/$DUNCAN${n#"$LAGER"}"; done
done
cmp "$C/normalized/$LAGER.jpg" "$C/normalized/$DUNCAN.jpg"
echo "Fertig: Duncan-Trilogie hat jetzt das richtige Foto."
