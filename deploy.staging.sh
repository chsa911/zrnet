#!/usr/bin/env bash
set -euo pipefail

cd /srv/zrnet-staging
git fetch origin
git reset --hard origin/staging

# Staging-Web muss die Staging-API ansprechen, nicht die echte
sed -i 's/zrnet-api-1/zrnet-staging-api-1/g' frontend/nginx.conf

docker compose config >/dev/null
docker compose up -d --build api web

# Caddy der echten Seite mit dem Staging-Netzwerk verbinden (falls noch nicht geschehen)
docker network connect zrnet-staging_default zrnet-caddy-1 2>/dev/null || true

docker compose ps