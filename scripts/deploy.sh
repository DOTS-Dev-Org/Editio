#!/usr/bin/env bash
# Deploy editio to Cloudflare (account: wr-editio).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$HOME/.config/dots-infra/cloudflare-multi-account.zsh"


echo "== whoami =="
wr-editio whoami | sed -n '1,6p'

echo "== d1 schema =="
# binding (DB) üzerinden: fiziksel D1 adı ne olursa olsun database_id çözülür
wr-editio d1 execute DB -c worker/wrangler.toml --remote --file="$ROOT/schema.sql" >/dev/null
echo "schema ok"

echo "== deploy worker =="
cd "$ROOT/worker"
wr-editio deploy

# No public endpoint (workers_dev = false): verify the old URL is closed.
echo "== public URL closed =="
code=$(curl -s -o /dev/null -w '%{http_code}' https://editio-api.editio.workers.dev/health || true)
echo "editio-api.editio.workers.dev -> $code (expected 404)"
