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

# Public snapshot (utils/publicSnapshot.js): visitors are served from a stored
# copy of all public pages, so new page texts only show after it is refreshed.
#  - default: refresh only the fixed pages (home, info pages, FAQ, lists ...)
#    and the sitemap. Takes seconds.
#  - REBUILD_SNAPSHOT=1 bash deploy.prod.sh: full rebuild of everything
#    (books, authors, themes ...). Takes ~2 hours and keeps the Neon database
#    awake; otherwise that happens nightly at 04:30 anyway.
# Runs inside the API container, which already has ADMIN_PASSWORD in its
# environment. A failure here does not stop the deploy.
echo "Waiting for API..."
for i in $(seq 1 30); do
  if docker exec zrnet-api-1 wget -qO- http://127.0.0.1:4000/api/public/seo/head >/dev/null 2>&1; then break; fi
  sleep 2
done
if [ "${REBUILD_SNAPSHOT:-0}" = "1" ]; then
  SNAP_ACTION=rebuild
else
  SNAP_ACTION=refresh-pages
fi
docker exec -e SNAP_ACTION="$SNAP_ACTION" zrnet-api-1 node -e '
const action = process.env.SNAP_ACTION;
fetch("http://127.0.0.1:4000/api/admin/public-snapshot/" + action, {
  method: "POST",
  headers: { cookie: "admin_auth=" + encodeURIComponent(process.env.ADMIN_PASSWORD || "") },
})
  .then(async (r) => {
    const body = await r.text();
    if (action === "rebuild") console.log("Public snapshot full rebuild started (HTTP " + r.status + "), takes about 2 hours");
    else console.log("Public snapshot pages refreshed (HTTP " + r.status + "): " + body);
  })
  .catch((e) => console.error("Public snapshot " + action + " failed:", e.message));
' || echo "Public snapshot $SNAP_ACTION could not be started"

docker exec zrnet-caddy-1 caddy reload --config /etc/caddy/Caddyfile
docker compose ps