#!/usr/bin/env bash
# Deploy editio to Cloudflare (account: wr-context7).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$HOME/.config/dots-infra/cloudflare-multi-account.zsh"

: "${ADMIN_TOKEN:?set ADMIN_TOKEN (e.g. source .env.ingest)}"

echo "== whoami =="
wr-context7 whoami | sed -n '1,6p'

echo "== d1 schema =="
# binding (DB) üzerinden: fiziksel D1 adı ne olursa olsun database_id çözülür
wr-context7 d1 execute DB -c worker/wrangler.toml --remote --file="$ROOT/schema.sql" >/dev/null
echo "schema ok"

echo "== deploy worker =="
cd "$ROOT/worker"
wr-context7 deploy

echo "== admin secret =="
printf '%s' "$ADMIN_TOKEN" | wr-context7 secret put ADMIN_TOKEN >/dev/null
echo "secret ok"

echo "== health =="
curl -fsS https://editio-api.dotsyazilim1.workers.dev/v1/stats
