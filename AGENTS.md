# editio — agent map (read this, not README.md: 462 lines)

## Map
- `cli/skills/editio/scripts/editio_search.py` — agent query path (resolve/docs/versions over CDN packs): grep `def `, read only the needed function.
- `cli/skills/editio/SKILL.md` — skill instructions installed to agents.
- `worker/src/index.ts` — kapalı Worker: yalnızca günlük cron (D1 bakım); `/v1/*` sadece yerel `wrangler dev`.
- `ingest/src/*.mjs` — crawl/parse/push pipeline; `run.mjs` entry, `check-stale.mjs` staleness.
- `docs-sources.json` — library catalog (single huge file: grep `"id"`, never read whole).
- `scripts/` — probes/checks/build-cdn/deploy.

## Token/speed rules
- Search with `rg` (respects .gitignore: 42 files). Never `grep -r .`: measured 21.0s over 370MB vs rg 0.042s, plus noisy hits.
- Never scan/read: `cdn-dist/` (51M packs), `worker/node_modules/` (318M), `.tmp/`.
- Docs queries: `EDITIO_MAX_DOCS_PER_HOUR=0` disables local budget for tests. Local CDN test: `python3 -m http.server 8791 --directory cdn-dist` + `EDITIO_CDN=http://127.0.0.1:8791`.
- Reply in Turkish, caveman style (global rules); commit subjects Turkish, short: `alan: değişiklik`.
- Branch yok: yeni branch açma/push'lama. Oturum başında `git branch --show-current` ile `main`'de olduğunu doğrula; sadece `main`'e commit+push.

## Kalıcı kural — public API kapalı (2026-12-11)
- `worker/wrangler.toml`'da `workers_dev = false` + `preview_urls = false` **her zaman**; bir daha açılmayacak. Gerekçe: her public Worker isteği reddedilse bile ücretli, D1 kotası da riske girer.
- Veri yolu yalnızca statik CDN pack'leri (`editiocdn.dots.net.tr` → R2). API ihtiyacı → CDN pack'i; yerel test → `cd worker && npx wrangler dev` (remote D1).
- Bu kural yalnızca kullanıcının açık "kuralı kaldır" talimatıyla değişir; dokümanda/izlenimde public API görürsen bu kurala göre kapat, açma.

## Verify (fast, no network)
```bash
node --check cli/bin/editio.mjs ingest/src/*.mjs scripts/*.mjs
python3 -m py_compile cli/skills/editio/scripts/editio_search.py
python3 -m json.tool docs-sources.json >/dev/null
node scripts/test-pipeline.mjs
```
