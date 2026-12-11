#!/usr/bin/env bash
# Deploy editio to Cloudflare (account: wr-editio).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Multi-account bootstrap defines wr-editio; location varies per machine (same candidates as ~/.zshrc).
for _cf_src in "$HOME/.config/dots-infra/cloudflare-multi-account.zsh" \
               "$HOME/.cursor/skills/cloudflare/scripts/cloudflare-multi-account.zsh" \
               '/Volumes/HIKVISION/Projects/SKILLS/Cloudflare/cloudflare-multi-account.zsh'; do
  if [ -f "$_cf_src" ]; then source "$_cf_src"; break; fi
done


echo "== whoami =="
wr-editio whoami | sed -n '1,6p'

echo "== d1 schema =="
# binding (DB) üzerinden: fiziksel D1 adı ne olursa olsun database_id çözülür
wr-editio d1 execute DB -c worker/wrangler.toml --remote --file="$ROOT/schema.sql" >/dev/null
echo "schema ok"

echo "== deploy worker =="
cd "$ROOT/worker"
wr-editio deploy
