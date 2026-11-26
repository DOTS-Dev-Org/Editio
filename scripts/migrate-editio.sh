#!/usr/bin/env bash
# editio veri taşıma: eski D1 (wr-context7) dump'ındaki chunk'ları editio
# hesabındaki D1'e ücretsiz plan kotası içinde yükler.
#
# İlerleme ÖLÇÜMÜ ucuzdur: COUNT(*) yerine MAX(id) (rowid → O(1), 1 satır okuma)
# okunur ve dump'taki sıralı id listesinde ikili aramayla konuma çevrilir.
# Böylece her tur 100K+ satır okumaz; günlük 5M okuma kotası yeni sürümlerin
# ingest'ine kalır.
#
# Kullanım:
#   bash scripts/migrate-editio.sh            # kalanı kota elverdiğince yükle
#   bash scripts/migrate-editio.sh --check    # sadece durum
#   EDITIO_MIGRATE_FORCE=1 ...                # gün kilidini atla
#   EDITIO_MIGRATE_BATCH=8000 ...             # tur başına chunk
#   EDITIO_MIGRATE_MAX_BATCHES=1 ...          # tur sayısını sınırla
#
# Cron (00:05 UTC, kota sıfırlandıktan sonra):
#   5 0 * * * cd /path/to/editio && bash scripts/migrate-editio.sh >>.tmp/migrate-editio.log 2>&1
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DUMP="${EDITIO_MIGRATE_DUMP:-$ROOT/.tmp/docs7-data.sql}"
IDS="$ROOT/.tmp/docs7-chunk-ids.txt"
STATE="$ROOT/.tmp/migrate-editio.last"
LOG="$ROOT/.tmp/migrate-editio.log"
BATCH="${EDITIO_MIGRATE_BATCH:-8000}"
MAX_BATCHES="${EDITIO_MIGRATE_MAX_BATCHES:-0}"
CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

source "$HOME/.config/dots-infra/cloudflare-multi-account.zsh"
if [ -f "$ROOT/.env.ingest" ]; then
  set -a
  source "$ROOT/.env.ingest"
  set +a
fi

mkdir -p "$ROOT/.tmp"
touch "$LOG"
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }

TODAY="$(date -u +%F)"
if [ "$CHECK_ONLY" = "0" ] && [ -f "$STATE" ] && [ "$(cat "$STATE")" = "$TODAY" ] \
   && [ "${EDITIO_MIGRATE_FORCE:-0}" != "1" ]; then
  log "bugün zaten tamamlandı ($TODAY) — zorlamak için EDITIO_MIGRATE_FORCE=1"
  exit 0
fi

if [ ! -f "$DUMP" ]; then
  log "HATA: dump bulunamadı: $DUMP"
  exit 1
fi

# dump id listesi (sıralı) — bir kez üretilir, sonra önbellekten okunur
if [ ! -s "$IDS" ]; then
  grep -o '^INSERT INTO "chunks" (.*VALUES([0-9]*' "$DUMP" \
    | sed -E 's/.*VALUES\(([0-9]+).*/\1/' > "$IDS"
  log "id listesi üretildi: $(wc -l < "$IDS" | tr -d ' ') kayıt"
fi
TOTAL="$(wc -l < "$IDS" | tr -d ' ')"

# MAX(id) → dump'taki konum (kaç chunk yüklü)
progress() {
  local maxid
  maxid="$(wr-editio d1 execute editio --remote --json \
    --command 'SELECT MAX(id) AS n FROM chunks;' 2>/dev/null \
    | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin); print(d[0]["results"][0]["n"] or 0)
except Exception: print(-1)')"
  [ "$maxid" = "-1" ] && { echo -1; return; }
  python3 - "$IDS" "$maxid" <<'PY'
import sys, bisect
ids = [int(x) for x in open(sys.argv[1])]
print(bisect.bisect_right(ids, int(sys.argv[2])))
PY
}

HAVE="$(progress)"
if [ "$HAVE" = "-1" ]; then
  log "HATA: D1 durumu okunamadı (token/kota?)"
  exit 1
fi

if [ "$CHECK_ONLY" = "1" ]; then
  log "durum: $HAVE/$TOTAL chunk (%$((HAVE * 100 / TOTAL))) · kalan $((TOTAL - HAVE)) · tahmini $(( (TOTAL - HAVE + 29999) / 30000 )) gün"
  exit 0
fi

log "başlangıç: mevcut=$HAVE hedef=$TOTAL batch=$BATCH"

round=0
while :; do
  round=$((round + 1))
  if [ "$HAVE" -ge "$TOTAL" ]; then
    log "taşıma tamam: $HAVE/$TOTAL"
    break
  fi
  if [ "$MAX_BATCHES" -gt 0 ] && [ "$round" -gt "$MAX_BATCHES" ]; then
    log "tur sınırı ($MAX_BATCHES) doldu"
    break
  fi

  START=$((HAVE + 1))
  END=$((HAVE + BATCH))
  [ "$END" -gt "$TOTAL" ] && END="$TOTAL"

  TMP="$(mktemp -t editio-migrate)"
  grep '^INSERT INTO "chunks"' "$DUMP" | sed -n "${START},${END}p" > "$TMP"
  log "yükleniyor: $START..$END ($((END - START + 1)) chunk)"
  OUT="$(wr-editio d1 execute editio --remote --file="$TMP" 2>&1)"
  rm -f "$TMP"
  printf '%s\n' "$OUT" | tail -4 >> "$LOG"

  if printf '%s' "$OUT" | grep -qiE 'exceed|too many rows|quota|limit reached|daily'; then
    log "günlük kota doldu — 00:00 UTC sonrası devam edilecek"
    break
  fi
  printf '%s' "$OUT" | grep -qi 'UNIQUE constraint failed' \
    && log "import retry çakışması (satırlar yazıldı), devam"

  NEW="$(progress)"
  if [ "$NEW" -le "$HAVE" ]; then
    log "ilerleme yok ($HAVE), durduruluyor"
    break
  fi
  log "ilerleme: $NEW/$TOTAL (+$((NEW - HAVE)))"
  HAVE="$NEW"
done

HAVE="$(progress)"
if [ "$HAVE" -ge "$TOTAL" ]; then
  # versions.chunk_count tek seferlik senkron (tam tarama; taşıma bittiği için kabul edilebilir)
  wr-editio d1 execute editio --remote --json \
    --command 'SELECT library_id, version, COUNT(*) AS n FROM chunks GROUP BY library_id, version;' 2>/dev/null \
    > /tmp/editio-counts.json
  python3 - <<'PY' > /tmp/editio-sync-counts.sql
import json
rows = json.load(open('/tmp/editio-counts.json'))[0]['results']
q = lambda s: s.replace("'", "''")
print("UPDATE versions SET chunk_count = CASE library_id || '@' || version")
for r in rows:
    print(f"WHEN '{q(r['library_id'])}@{q(r['version'])}' THEN {int(r['n'])}")
print("ELSE 0 END;")
PY
  wr-editio d1 execute editio --remote --file=/tmp/editio-sync-counts.sql >/dev/null 2>&1 \
    && log "chunk_count senkronize edildi"
  if [ -n "${EDITIO_ADMIN_TOKEN:-}" ]; then
    curl -fsS -X POST -H "x-admin-token: $EDITIO_ADMIN_TOKEN" \
      https://editio-api.editio.workers.dev/v1/admin/purge >/dev/null 2>&1 \
      && log "workers cache purge edildi"
  fi
  printf '%s' "$TODAY" > "$STATE"
  log "taşıma tamam: $HAVE/$TOTAL"
else
  log "durum: $HAVE/$TOTAL chunk (%$((HAVE * 100 / TOTAL))) · kalan $((TOTAL - HAVE))"
fi
exit 0
