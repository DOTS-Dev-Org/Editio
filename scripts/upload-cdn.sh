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
  # Pinned exact: CI runs this with CF tokens in env; never float on latest.
  # Keep in sync with worker/package-lock.json (dependabot bumps both).
  WR=(npx wrangler@4.173.0)
fi

# Catalog-driven + changed-only: upload a pack only when its sha256 differs
# from the live catalog (unchanged packs are already in R2). Any fetch/parse
# failure falls back to uploading everything. Catalog/stats/sig below still
# upload unconditionally, packs first so clients never see dangling pointers.
while IFS= read -r f; do
  [ -n "$f" ] || continue
  "${WR[@]}" r2 object put "$BUCKET/$f" --file "$DIST/$f" --remote -y \
    --content-type application/gzip \
    --cache-control "public, max-age=31536000, immutable" >/dev/null
  echo "uploaded $f"
done < <(node -e '(async()=>{const fs=require("fs"),crypto=require("crypto"),path=require("path");const dist=process.argv[1];const base=(process.argv[2]||"https://editiocdn.dots.net.tr").replace(/\/+$/,"");const cat=JSON.parse(fs.readFileSync(path.join(dist,"catalog.json"),"utf8"));const packs=(cat.libraries||[]).filter(l=>l.pack).map(l=>l.pack);const live={};try{const r=await fetch(base+"/catalog.json");if(r.ok){const lc=await r.json();for(const l of lc.libraries||[])if(l.pack)live[l.pack]=l.pack_sha256||"";}}catch{}const changed=[];for(const p of packs){const h=crypto.createHash("sha256").update(fs.readFileSync(path.join(dist,p))).digest("hex");if(live[p]!==h)changed.push(p);}console.error("changed-only: "+changed.length+"/"+packs.length+" packs");for(const p of changed)console.log(p);})().catch(e=>{console.error("changed-only check failed, uploading all: "+e.message);const c=JSON.parse(require("fs").readFileSync(process.argv[1]+"/catalog.json","utf8"));for(const l of c.libraries)if(l.pack)console.log(l.pack);});' "$DIST" "${EDITIO_CDN:-https://editiocdn.dots.net.tr}")

# WAF allowlist (new ∪ live packs) before the catalog that points at them.
node scripts/cdn-guard.mjs --dist "$DIST"

for f in catalog.json stats.json; do
  "${WR[@]}" r2 object put "$BUCKET/$f" --file "$DIST/$f" --remote -y \
    --content-type application/json \
    --cache-control "public, max-age=300" >/dev/null
  echo "uploaded $f"
done

# Catalog signature last (legacy pair for pre-atomic clients; new clients
# verify the embedded `_sig` inside catalog.json itself, so catalog+sig can
# never skew at the edge. Origin TTL above is 300s; the zone edge Cache Rule
# still holds catalog+stats 1h, which only bounds legacy-pair skew.)
"${WR[@]}" r2 object put "$BUCKET/catalog.json.sig" --file "$DIST/catalog.json.sig" --remote -y \
  --content-type text/plain \
  --cache-control "public, max-age=300" >/dev/null
echo "uploaded catalog.json.sig"

# Best-effort edge purge: only speeds up visibility now (atomic catalog is
# self-verifying; a stale edge entry is an older VALID catalog). Needs Zone
# Cache Purge on the MIVO token — warn-only. (2026-12-11: token lacking it
# caused a pair-skew outage for new clients; atomic `_sig` removes the
# failure mode, purge is cosmetic since.)
ZONE_ID=$(curl -sS -m 20 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/zones?name=dots.net.tr" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)?.result?.[0]?.id??"")}catch{console.log("")}})' || true)
if [ -n "$ZONE_ID" ]; then
  if curl -sS -m 30 -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
      "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/purge_cache" \
      -d '{"files":["https://editiocdn.dots.net.tr/catalog.json","https://editiocdn.dots.net.tr/catalog.json.sig","https://editiocdn.dots.net.tr/stats.json"]}' \
      | grep -q '"success":true'; then
    echo "purged catalog/stats edge cache"
  else
    echo "::warning::cache purge failed (MIVO token needs Zone Cache Purge); new catalog becomes visible within the 1h edge TTL"
  fi
fi
echo "done: https://editiocdn.dots.net.tr/catalog.json"
