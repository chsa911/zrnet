#!/usr/bin/env bash
# Cover-Fotos doppelter Lagereinträge auf das registrierte Buch übernehmen (Einträge ohne Titel, 26.12.2026).
# Kopiert nur: löscht nichts, benennt nichts um, überschreibt kein vorhandenes Cover.
# Kann gefahrlos mehrfach laufen. Start (ohne Deployment):
#   ssh root@46.224.178.235 "cd /srv/zrnet && git fetch -q origin && git show origin/master:dubletten_cover_uebernehmen_lager_ohne_titel.sh | bash"
set -u
C="${COVERS_DIR:-/srv/zrnet/uploads/covers}"
[ -d "$C" ] || { echo "Cover-Ordner $C nicht gefunden"; exit 1; }
kopiert=0; vorhanden=0; ohne=0; fehler=0
has_cover(){ [ -f "$C/normalized/$1.jpg" ] || [ -f "$C/$1.jpg" ]; }
take(){ # $1=Lagereintrag $2=registriertes Buch $3=Titel
  if has_cover "$2"; then echo "schon ein Cover da:  $3"; vorhanden=$((vorhanden+1)); return; fi
  if ! has_cover "$1"; then echo "KEIN Foto gefunden:  $3"; ohne=$((ohne+1)); return; fi
  local d s ok=1
  for d in normalized .; do
    for s in "" "-home"; do
      [ -f "$C/$d/$1$s.jpg" ] || continue
      [ -e "$C/$d/$2$s.jpg" ] && continue
      cp -p "$C/$d/$1$s.jpg" "$C/$d/$2$s.jpg" && cmp -s "$C/$d/$1$s.jpg" "$C/$d/$2$s.jpg" || ok=0
    done
  done
  if [ "$ok" = 1 ]; then echo "Cover übernommen:    $3"; kopiert=$((kopiert+1))
  else echo "FEHLER beim Kopieren: $3"; fehler=$((fehler+1)); fi
}
# --- 20 doppelte Lagereinträge (noch in der Datenbank) ---
take fa9ac3e4-461b-4f9d-8d5d-c6e0fe22b4c5 809b1d87-47bc-4f4a-9a0e-7538ff53f79a "Naturmedizin heute"
take 5cf52a88-afac-46db-a188-755b7e2b20de 3fe13ac6-f6a6-4c39-abd8-ea0e908ba75b "Arzt am Bambusvorhang Indochinas"
take babf68fc-7061-460f-95da-4c6b6c055e94 0f78dfaf-4ef8-4736-ab94-23c15ed9cf9f "Sommer am Meer und anderswo"
take 3d5cfe2c-c076-4444-b2ec-ccdb87e0fd5d 2d58cb69-cdc4-4aec-9935-0c15b632b233 "Japanese Fairy Tales"
take e31839f5-2581-4457-988e-cb86b19b97c0 8028e325-35cf-4df0-aaf2-433c5977e018 "Die Frauen Sigmund Freuds"
take d49c5adb-66c8-4a8e-a52b-d2c9c200b299 06355143-f6af-4532-9b15-e6df7affef95 "Duncan-Trilogie"
take 63b2fe56-4860-4a6e-930a-316b1d63859a 3bc6cb58-44f0-4523-b16a-52817405575d "Unglaublich aber wahr"
take ac7d9037-fdf6-4784-9b31-6b8723283a74 feaba64c-3414-42b7-a7d9-564408ac2f9e "Pretty powerful"
take 0fcb6ab1-270f-4b58-b4c4-919ed6c22527 005899d5-2c46-4cfd-af2c-041b922a6da5 "Dreissig neue Erzähler des neuen Russlands"
take b0aa5f83-a82d-4423-9a54-da6d137e2b80 0b365ed0-bad1-4b17-a901-3f999ee5111e "Die Iden des März"
take af937bb6-a130-42ce-ae93-7180e0150cba 96524eb9-375a-4fe4-a996-ae7e2d001693 "Zum letzten Meer"
take 3490552f-efcb-4467-be49-9f71a085aee7 1624abc2-365a-48ea-ba14-79270d102e77 "In den Wäldern des Nordens"
take 77113476-c181-48cc-acbe-2f8dc4f8efe1 dc4a486d-9b84-48cb-9f30-bfa3033a0930 "Unaufhaltbar"
take c3b29a83-8abb-4025-a48d-2f4ebeaf2202 00d092f1-3105-4049-9ac9-f3e7c36169cc "Ich war Kaiser von China"
take 0b1bf409-c229-47a8-9787-3e2f1056b129 54cacafe-ebf7-49c9-ae5c-fb95a3e2b37a "Jahrbuch der Karl-May-Gesellschaft"
take 24717591-06cb-4bbc-946d-c0f20c0150da 3b56dfd3-8a8f-4624-871c-42c59c91bd83 "Giulia"
take 8038b0ca-5eda-4e49-877c-b931ed6edc05 e5583cfa-4110-4ffe-bb56-826b88624564 "Das ärztliche Hausbuch"
take 5ce785fc-8df1-4b02-bc5d-4b778162e59c 3d271347-36d4-482b-937e-4cd2d0146d48 "Pforten der Hölle"
take 1bd0b3d5-da17-4f85-be3f-ddc443cc2895 1057eab5-6b5d-4c9f-ad59-0de16a401bbf "Die chinesische Geliebte"
take b74e2a32-dc2c-44c3-bfa4-e95b59f105da e079db14-ad4a-4f9b-80a0-545166e62c0b "Hochzeit in Tibet"
# --- 9 am 26.12.2026 gelöschte Lagereinträge (Zeilen in lager_geloescht_20261226) ---
take 4aa1686b-a7d3-4613-8bd3-625cc95bfa17 1c3a342d-1df1-4a1a-a39b-f5d315c3c4c2 "Warum lesen? Warum nicht?"
take 9d051a5e-2494-4334-ab2a-68b412925e1b 014b2d15-0342-431e-9017-e9fb959da8c6 "Dog Dogs"
take f4fb5953-63b5-4f9f-b68f-0e215ce812e3 3f628a54-f66c-46ec-b91b-493b17d28975 "Things You Save in a Fire"
take 92c30065-3e09-4598-9c83-7eed512743ff 3565bd19-bcd6-49eb-800f-e4127b2af53b "Die schönsten Berge"
take a6d6f16d-d9f3-4b23-8f6c-a732c9e22f17 5d46b936-95a0-4f70-91f7-d6c731eb5b84 "Glamour Girl"
take 84131384-f380-4fb3-85ca-f07de2eb54af ddd9702d-82f3-47db-b136-09d76e62cb4e "Growing up in Kuwait"
take ef7ec053-bf58-4aa6-b7e2-ed28d9e7a63a 8f16da4e-aede-4cc2-9cd1-65eb661121c5 "Acu-yoga"
take 86e60bdf-bfc7-4393-99dc-300f8562b249 c93d9a30-6173-4221-b421-17ce1dc50577 "Mein Herr und Gebieter"
take 3e21ad54-a113-4c5d-a960-9e707943c6bd be9a3867-bc97-445b-b32f-5f23c7419543 "Geschichte der Inquisition im Mittelalter"
echo "Fertig. Übernommen: $kopiert | schon ein Cover da: $vorhanden | kein Foto gefunden: $ohne | Fehler: $fehler"
