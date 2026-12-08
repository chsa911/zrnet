#!/usr/bin/env bash
set -euo pipefail

cd /srv/zrnet

# Snapshot covers before deploying — stored as dated tar on the server
SNAP="/srv/zrnet-backups/covers-$(date +%Y%m%d-%H%M%S).tar.gz"
mkdir -p /srv/zrnet-backups
tar -czf "$SNAP" -C /srv/zrnet/uploads covers 2>/dev/null && echo "Cover snapshot: $SNAP" || echo "Cover snapshot skipped (no covers yet)"

# Keep only the last 2 snapshots
ls -t /srv/zrnet-backups/covers-*.tar.gz 2>/dev/null | tail -n +3 | xargs rm -f || true

git fetch origin
git reset --hard origin/master

docker compose config >/dev/null
docker compose up -d --build api web

# Optional: rebuild the public snapshot (utils/publicSnapshot.js) so changes
# to page titles, descriptions, canonical URLs etc. go live now and not only
# after the nightly rebuild at 04:30. A full rebuild takes ~2 hours and keeps
# the Neon database awake, so it only runs when asked for:
#   REBUILD_SNAPSHOT=1 bash deploy.prod.sh
# Runs inside the API container, which already has ADMIN_PASSWORD in its
# environment. A failure here does not stop the deploy.
if [ "${REBUILD_SNAPSHOT:-0}" = "1" ]; then
echo "Waiting for API..."
for i in $(seq 1 30); do
  if docker exec zrnet-api-1 wget -qO- http://127.0.0.1:4000/api/public/seo/head >/dev/null 2>&1; then break; fi
  sleep 2
done
docker exec zrnet-api-1 node -e '
fetch("http://127.0.0.1:4000/api/admin/public-snapshot/rebuild", {
  method: "POST",
  headers: { cookie: "admin_auth=" + encodeURIComponent(process.env.ADMIN_PASSWORD || "") },
})
  .then((r) => console.log("Public snapshot rebuild started (HTTP " + r.status + "), takes about 2 hours"))
  .catch((e) => console.error("Public snapshot rebuild failed:", e.message));
' || echo "Public snapshot rebuild could not be started"
else
  echo "Public snapshot not rebuilt (nightly at 04:30; use REBUILD_SNAPSHOT=1 to rebuild now)"
fi

docker exec zrnet-caddy-1 caddy reload --config /etc/caddy/Caddyfile
docker compose ps