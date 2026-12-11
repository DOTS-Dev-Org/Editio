#!/usr/bin/env bash
# Re-ingest everything (or a subset: ./ingest.sh typescript,react).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

set -a; . ./.env.ingest; set +a
: "${EDITIO_CF_API_TOKEN:?missing EDITIO_CF_API_TOKEN in .env.ingest}"
: "${EDITIO_CF_ACCOUNT_ID:?missing EDITIO_CF_ACCOUNT_ID in .env.ingest}"

APPEND_FLAG=""
if [ "${APPEND:-0}" = "1" ]; then
  APPEND_FLAG="--append"
fi

if [ $# -gt 0 ]; then
  node ingest/src/run.mjs --only "$1" $APPEND_FLAG --max-files "${MAX_FILES:-250}" --concurrency "${CONCURRENCY:-4}"
else
  node ingest/src/run.mjs --all $APPEND_FLAG --max-files "${MAX_FILES:-250}" --concurrency "${CONCURRENCY:-4}"
fi
