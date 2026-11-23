# docs7

Context7 tarzı, **sürüm farkındalıklı** doküman servisi. Skill + CLI kullanıcıya,
indeks ve arama arka planda (Cloudflare Worker + D1 FTS5).

- API: <https://docs7-api.dotsyazilim1.workers.dev>
- Kapsam: **50 kütüphane** · 72.650 section · 81 MB metin
- Assembly: resmî **NASM** manual kaynağı (`netwide-assembler/nasm`, BSD-2-Clause)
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
docs7 docs python "asyncio.create_task"         # kısa id de çalışır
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
  "quality": "strong",            // strong | weak | none
  "license": "CC-BY-4.0",
  "sections": [{ "title": "...", "path": "...", "source_url": "...", "content": "..." }]
}
```

`match != exact` ise skill bunu kullanıcıya söylemek zorunda. Sessiz `latest`
dönüşü yasak.

`quality` aramanın kendine güvenidir: `weak` → indeks bu konuyu büyük ihtimalle
kapsamıyor, ajan resmî dokümana düşmeli. Örnek: Go stdlib referansı indekste
yok, `http.HandleFunc` sorgusu `weak` döner.

`libraryId` toleranslı: `/python/cpython` yerine `python` da geçilebilir
(yanıtta `resolved_from` görünür).

### Sıralama (rerank)

FTS5 `bm25` adaylarını şu sinyallerle yeniden sıralar:

- **Kimlik ağırlığı**: `create_task`, `useActionState`, `$state` gibi API
  adları düz kelimelerden 3× ağır sayılır.
- **Başlık eşleşmesi**: bölüm başlığı istenen ad ise (`` `useActionState(...)` ``,
  `filter()`, `$state`) belirgin şekilde öne alınır; başlığı *tam* eşleşen bölüm
  her zaman ilk sıraya yükseltilir.
- **İmza/definition satırı** içeren bölümler (API referansı) öne alınır.
- Derin alt başlıklar, "How X works" / "X vs Y" tipi anlatımlar ve
  changelog/migration sayfaları geriye düşer.
- Kısa ama doğru bölümler bm25'in uzunluk cezasına takılmasın diye başlık
  eşleşmesi bm25 tabanından bağımsız uygulanır.

### Sunum normalizasyonu

Kaynak ne olursa olsun ajan aynı biçimi görür (serve zamanında, yeniden ingest
gerekmez):

- RST `.. code-block:: python` / `::` literal blokları → ``` fenced blok
- RST `.. function:: name(sig)` → fenced imza, gövdesi dedent edilir
- RST rolleri (`:class:`X``, `:meth:`X``) → satır içi kod
- MDX sarmalayıcı etiketleri (`<DeepDive>`, `</Note>`) → atılır
- Uzun bölümler kesilirken açık kalan fence kapatılır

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
node ingest/src/eval.mjs       # 21 sorgu, top-K (gevşek: doğru sayfa üst sıralarda mı)
node scripts/probe.mjs         # 15 sorgu, katı: API imza bölümü top-1'de mi
node scripts/check-format.mjs  # 151 bölüm: fence dengesi, RST/MDX artığı
node --no-warnings scripts/sql-check.mjs   # worker SQL'i yerel SQLite+FTS5'te doğrular
OPENCODE_API_KEY=... node scripts/agent-test.mjs   # uçtan uca ajan testi
```

```
PASS    /vercel/next.js            proxy middleware request headers   Modifying downstream request headers
...
top-1: 21/21 (100%)
top-5: 21/21 (100%)
```

`probe.mjs` API şeklini ölçer (`useActionState(...)`, `defineProps()`,
`$state` gibi başlıklar top-1'de mi). `agent-test.mjs` gerçek bir modeli
(`deepseek-v4.1-flash`) sadece docs7 skill'i + `docs7` CLI ile çalıştırır ve
yanıtın güncel API'yi içerdiğini doğrular; ayrıca indekste olmayan kütüphane
sorusunda uydurmadığını kontrol eder.

Arama hattı: FTS5 `bm25` + **OR retrieval → coverage rerank** (kimlik ağırlığı,
başlık eşleşmesi, imza bonusu), sayfa-yolu bonusu, changelog/upgrade cezası,
camelCase prefix eşleşmesi (`"rest"*` → `@RestController`).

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
| MIT / Apache-2.0 / BSD | Next.js, Node, Angular, Svelte, Astro, Rust, Go, Swift, Groovy, NASM | serbest |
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
worker/src/index.ts     API (routing, FTS, rerank, normalization, sürüm çözümleme, cache)
ingest/src/             versions · source (sparse clone) · parse · push · run · merge-catalog · eval
cli/bin/docs7.mjs       CLI (zero-dep)
cli/skills/docs7/       agent skill şablonu
scripts/probe.mjs       katı sıralama ölçümü
scripts/check-format.mjs biçim/lint kontrolü
scripts/agent-test.mjs  uçtan uca ajan testi
```

## Bilinen sınırlar

- Kütüphane başına **tek sürüm** indekslenir (upstream varsayılan dal). Eski
  major sürüm için `--version 15` istersen `match=latest` döner ve skill bunu
  söyler. Çoklu sürüm için ingest tarafında sürüm başına ayrı yazım gerekir.
- **Go stdlib referansı yok**: `golang/website` sadece rehber/tutorial içerir,
  `net/http` gibi paket referansları indekste değil. Böyle durumlarda
  `quality=weak` döner ve ajan resmî dokümana yönlendirir.
- Katalog 50 kütüphane; Tailwind, Prisma, Zustand gibi popüler JS kütüphaneleri
  `docs-sources.json`'a eklenip yeniden ingest edilmedikçe bulunmaz.
