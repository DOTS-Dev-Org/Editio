#!/usr/bin/env bash
# Re-ingest everything (or a subset: ./ingest.sh typescript,react).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

set -a; . ./.env.ingest; set +a
: "${DOCS7_ADMIN_TOKEN:?missing DOCS7_ADMIN_TOKEN in .env.ingest}"

if [ $# -gt 0 ]; then
  node ingest/src/run.mjs --only "$1" --max-files "${MAX_FILES:-250}" --concurrency "${CONCURRENCY:-4}"
else
  node ingest/src/run.mjs --all --max-files "${MAX_FILES:-250}" --concurrency "${CONCURRENCY:-4}"
fi
