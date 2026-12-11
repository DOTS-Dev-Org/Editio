#!/usr/bin/env bash
# Upload ./cdn-dist (from scripts/build-cdn.mjs) to the editio-cdn R2 bucket
# behind https://editiocdn.dots.net.tr. Packs first, catalog last so clients
# never see a catalog pointing at missing packs.
#
# Auth (Mivo account, which owns the bucket and the dots.net.tr zone):
#   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID, or the aliases
#   MIVO_CF_API_TOKEN / MIVO_CF_ACCOUNT_ID (used if the former are unset;
#   same names as the GitHub Actions secrets and the local multi-account
#   bootstrap, e.g. after `source .../cloudflare-multi-account.zsh`).
# Wrangler: $WRANGLER (path to binary) if set, else `npx wrangler`.
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="${1:-cdn-dist}"
BUCKET=editio-cdn

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -n "${MIVO_CF_API_TOKEN:-}" ]; then
  CLOUDFLARE_API_TOKEN="$MIVO_CF_API_TOKEN"
  export CLOUDFLARE_API_TOKEN
fi
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ] && [ -n "${MIVO_CF_ACCOUNT_ID:-}" ]; then
  CLOUDFLARE_ACCOUNT_ID="$MIVO_CF_ACCOUNT_ID"
  export CLOUDFLARE_ACCOUNT_ID
fi

if [ -n "${WRANGLER:-}" ]; then
  WR=("$WRANGLER") # single binary path (may contain spaces)
else
  WR=(npx wrangler)
fi

for f in "$DIST"/packs/*.gz; do
  [ -e "$f" ] || continue
  "${WR[@]}" r2 object put "$BUCKET/packs/$(basename "$f")" --file "$f" --remote -y \
    --content-type application/gzip \
    --cache-control "public, max-age=31536000, immutable" >/dev/null
  echo "uploaded packs/$(basename "$f")"
done

# WAF allowlist (new ∪ live packs) before the catalog that points at them.
node scripts/cdn-guard.mjs --dist "$DIST"

for f in catalog.json stats.json; do
  "${WR[@]}" r2 object put "$BUCKET/$f" --file "$DIST/$f" --remote -y \
    --content-type application/json \
    --cache-control "public, max-age=3600" >/dev/null
  echo "uploaded $f"
done
echo "done: https://editiocdn.dots.net.tr/catalog.json"
