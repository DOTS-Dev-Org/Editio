# docs7

Context7 tarzı, **sürüm farkındalıklı** doküman servisi. Skill + CLI kullanıcıya,
indeks ve arama arka planda (Cloudflare Worker + D1 FTS5).

- API: <https://docs7-api.dotsyazilim1.workers.dev>
- Kapsam: **49 kütüphane / 50 istek** · 72.288 section · 80 MB metin
- Atlanan: **Assembly** — hiçbir mimari için resmî + lisanslı doküman reposu yok
  (`docs-sources.json` içinde `enabled:false` + gerekçe)
- Backend: Workers + D1 (SQLite **FTS5**, harici içerik tablosu) — AI Search yok, sıfır vektör maliyeti
- İstemci: `docs7` CLI (Node ≥18, bağımlılık yok) + `SKILL.md`
- Kalite: 20 soruluk eval → **top-1 %95, top-5 %100**

```
GitHub docs repos
      │  ingest/  (sparse git clone → heading sectioning → D1 batch)
      ▼
D1  chunks + chunks_fts (bm25)   versions   libraries/aliases
      │
      ▼
Worker  /v1/search /v1/versions /v1/docs /v1/section /v1/stats
      │        (+ Cache API, 1h)
      ▼
docs7 CLI  ──►  SKILL.md  ──►  agent
```

## Hızlı başlangıç

```bash
npm i -g DOTS-Dev-Org/context7     # veya: npm link  (repo içinde)
docs7 setup                        # skill'i claude/opencode/cursor/agents'e kurar
docs7 stats
```

Kullanım:

```bash
docs7 library "next.js" "proxy middleware"      # -> /vercel/next.js
docs7 docs /vercel/next.js "proxy middleware" --version 16 --lang ts
docs7 versions /vercel/next.js
docs7 search fastapi
```

`docs7 setup` sonrası ajan, kütüphane sorusunda önce `docs7 library`, sonra
`docs7 docs` çağırır. Skill metni: [`cli/skills/docs7/SKILL.md`](cli/skills/docs7/SKILL.md).

## API

| Endpoint | İş |
|---|---|
| `GET /v1/search?libraryName=&query=` | isim/alias → `libraryId` |
| `GET /v1/libraries?q=` | indeksteki kütüphaneler |
| `GET /v1/versions?libraryId=` | indeksli sürümler |
| `GET /v1/docs?libraryId=&query=&version=&lang=&limit=` | arama + section döndürme |
| `GET /v1/section?libraryId=&key=` | tek section (tam metin) |
| `GET /v1/stats` | boyut |
| `POST /v1/admin/ingest` | `X-Admin-Token` ile chunk yazımı |

`/v1/docs` yanıtı sürüm sözleşmesini her zaman taşır:

```json
{
  "requested_version": "5.9.3",
  "served_version": "7.0.2",
  "match": "latest",              // exact | minor | major | latest
  "license": "CC-BY-4.0",
  "sections": [{ "title": "...", "path": "...", "source_url": "...", "content": "..." }]
}
```

`match != exact` ise skill bunu kullanıcıya söylemek zorunda. Sessiz `latest`
dönüşü yasak.

## Ingestion

```bash
export DOCS7_ADMIN_TOKEN=...      # .env.ingest
node ingest/src/run.mjs --list
node ingest/src/run.mjs --only typescript,react --max-files 40
node ingest/src/run.mjs --all --max-files 250 --concurrency 4
```

- `docs-sources.json` → 50 kayıt: `repo`, `docsPath`, `include` glob, lisans, `versionSource`.
- `versionSource`: npm, pypi, crates, nuget, maven, packagist, rubygems, pub, github-tags, static.
- Parse: Markdown/MDX, reStructuredText, AsciiDoc, DocBook (XML/SGML), Texinfo, POD, RDoc.
- Chunk = başlık bölümü; **kod bloğu asla bölünmez**; `heading_path` breadcrumb olarak indekste.
- Yeniden ingest idempotent: `(library, version)` chunk'ları silinip yeniden yazılır.

## Kalite ölçümü

```bash
node ingest/src/eval.mjs          # 20 sorgu, top-K kontrolü

PASS    /vercel/next.js            proxy middleware request headers   Modifying downstream request headers
...
top-1: 19/20 (95%)
top-5: 20/20 (100%)
```

Arama hattı: FTS5 `bm25` + **OR retrieval → coverage rerank** (başlık 2x, gövde 1x),
sayfa-yolu bonusu, changelog/upgrade cezası, camelCase prefix eşleşmesi
(`"rest"*` → `@RestController`).

## Sürüm politikası

1. `exact` → 2. `minor` (`5.9.x`) → 3. `major` (`5.x`) → 4. `latest`.
2. Doküman gövdesi çoğu projede tek (latest) sürümden gelir; hangi sürümden
   geldiği `versions.version` ve her section'da `indexed version` olarak görünür.
3. API `available_versions` döndürür; istemci farkı kullanıcıya bildirir.

## Kaynak lisansları

`docs-sources.json` her kayıt için SPDX lisansı taşır. Öne çıkanlar:

| Lisans | Kaynaklar | Not |
|---|---|---|
| CC-BY-4.0 | TypeScript, React, Vue, Express, .NET, PowerShell, Kotlin | atıf zorunlu, ticari OK |
| CC-BY-SA-2.5 | MDN (JavaScript, HTML/CSS) | share-alike: türev indeks aynı lisansla |
| MIT / Apache-2.0 / BSD | Next.js, Node, Angular, Svelte, Astro, Rust, Go, Swift, Groovy | serbest |
| Standard C++ Foundation grant | C++ (Core Guidelines) | ISO dil referansı (LaTeX, lisans dosyası yok) mirror'lanmaz |
| GFDL-1.3 | GCC (C) | lisans metni korunmalı |
| GPL / LGPL | WordPress, Nix, R | kaynak kod lisansı; doküman metni ayrı |
| PostgreSQL | SQL (PostgreSQL manueli) | |
| PHP-3.01 | PHP | DocBook XML |
| Ruby / Artistic | Ruby, Perl | |

Her yanıt `license` + `source_url` döndürür. Lisansı belirsiz kaynak indekse alınmaz.

## Deploy

```bash
source ~/.config/dots-infra/cloudflare-multi-account.zsh
wr-context7 d1 execute docs7 --remote --file=./schema.sql   # ilk kurulum
cd worker && wr-context7 deploy
printf '%s' "$ADMIN_TOKEN" | wr-context7 secret put ADMIN_TOKEN
```

- Hesap: `CONTEXT7_CF_ACCOUNT_ID` (`wr-context7`)
- D1: `docs7` → `94398566-c24e-43fd-86e7-e5e42cd6760e`
- Worker: `docs7-api` → <https://docs7-api.dotsyazilim1.workers.dev>
- Secret: `ADMIN_TOKEN` (yalnızca ingest için). Public okuma anahtarsız.
- Opsiyonel: `DOCS_API_KEY` secret'ı set edilirse tüm okuma uçları Bearer ister.

## Dizinler

```
schema.sql              D1 şeması + FTS5 + trigger'lar
docs-sources.json       50 kaynak kataloğu
worker/src/index.ts     API (routing, FTS, sürüm çözümleme, cache)
ingest/src/             versions · source (sparse clone) · parse · push · run · merge-catalog
cli/bin/docs7.mjs       CLI (zero-dep)
cli/skills/docs7/       agent skill şablonu
```
