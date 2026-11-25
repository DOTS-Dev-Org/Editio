# editio

Sürüm farkındalıklı doküman servisi: ajan çalıştırdığı sürümü söyler, editio o
sürümün bölümlerini kaynağıyla döndürür — sessizce `latest` dönmez. Skill + CLI
kullanıcıya, indeks ve arama arka planda (Cloudflare Worker + D1 FTS5).

Adı Latince *editio* (basım/edisyon): her yanıt hangi edisyondan geldiğini taşır.

- API: <https://editio-api.dotsyazilim1.workers.dev>
- Doğrulama/fallback API: <https://editio-verify.pettakip.workers.dev> (production D1'in tam kopyası; 54/54 yeni kaynak doğrulandı)
- Kapsam: **118 kütüphane** kataloğu; Rust/Go, frontend (Tailwind, shadcn/ui, Radix, TanStack Router, Redux Toolkit, Motion, Three.js, R3F, Zod), AI/ML (LangChain, LangGraph, LlamaIndex, OpenAI/Anthropic/Google SDK, MCP, Ollama, vLLM, llama.cpp, Transformers, Diffusers, Docling, Unstructured, PyMuPDF), mobil/masaüstü (SwiftUI, SwiftData, Jetpack Compose, Expo, Tauri, Avalonia), backend/altyapı (tRPC, Auth.js, Clerk, Better Auth, Stripe, Cloudflare Workers, Hono, Docker Compose, Kubernetes, Supabase, SQLAlchemy, Alembic, Mongoose, Firebase) ve medya (LiveKit Agents, Deepgram, ElevenLabs, FFmpeg) dahil
- İndeks: **109 kütüphane · 131.004 section · 130,7 MB** (54 yeni kaynak dahil; Rust/Go'nun 9 kaydı katalogda, henüz ingest edilmedi). Canlı doğrulama: 54/54 OK (production D1'in tam kopyası üzerinde). `editio-api` D1 ücretsiz planının günlük okuma kotası dolduğunda 500 döner; kota 00:00 UTC'de sıfırlanır.
- Assembly: resmî **NASM** manual kaynağı (`netwide-assembler/nasm`, BSD-2-Clause)
- Backend: Workers + D1 (SQLite **FTS5**, harici içerik tablosu) — AI Search yok, sıfır vektör maliyeti
- İstemci: `editio` CLI (Node ≥18, bağımlılık yok) + `SKILL.md`
- Kalite: 21 soruluk eval → **top-1 %100, top-5 %100**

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
editio CLI  ──►  SKILL.md  ──►  agent
```

## Hızlı başlangıç

> Depo şu an **private** ve paket npm'de yayınlı değil; `npm i -g DOTS-Dev-Org/editio`
> ancak depo public yapıldıktan sonra çalışır. Bugün için tarball kurulumu kullan:

```bash
npm pack && npm i -g ./editio-1.0.0.tgz   # A) tarball (bugün çalışır)
# npm i -g github:DOTS-Dev-Org/editio  # B) depo public olunca
# npm i -g editio                         # C) npm publish sonrası
# npm link                               # geliştirme

editio setup                        # skill'i claude/opencode/cursor/agents'e kurar
editio stats
```

Paylaşım sırası: `npm publish` (veya repoyu public yap / tarball dağıt) → kullanıcı
`npm i -g ...` → `editio setup` → `editio stats`. Okuma uçları anahtarsızdır;
`EDITIO_API_KEY` secret'ı set edilirse kullanıcı `editio config set-key <key>` yapar.

Kullanım:

```bash
editio library "next.js" "proxy middleware"      # -> /vercel/next.js
editio docs /vercel/next.js "proxy middleware" --version 16 --lang ts
editio docs python "asyncio.create_task"         # kısa id de çalışır
editio versions /vercel/next.js
editio search fastapi
```

`editio setup` sonrası ajan, kütüphane sorusunda önce `editio library`, sonra
`editio docs` çağırır. Skill metni: [`cli/skills/editio/SKILL.md`](cli/skills/editio/SKILL.md).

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
export EDITIO_ADMIN_TOKEN=...      # .env.ingest
node ingest/src/run.mjs --list
node ingest/src/run.mjs --only typescript,react --max-files 40
node ingest/src/run.mjs --all --max-files 250 --concurrency 4

# Yeni kütüphaneleri D1 okuma kotasını yakmadan ekle (salt INSERT, DELETE/SELECT yok)
node ingest/src/run.mjs --append --only tailwind,shadcn,swiftui --max-files 300
```

- `docs-sources.json` → 118 kayıt: `repo`, `docsPath`, `include` glob, lisans, `versionSource`.
- `versionSource`: npm, pypi, crates, nuget, maven, packagist, rubygems, pub, github-tags, static.
- Parse: Markdown/MDX, reStructuredText, AsciiDoc, DocBook (XML/SGML), Texinfo, POD, RDoc, **HTML (TypeDoc/three.js)**, **Jupyter `.ipynb`**, **Apple DocC JSON**.
- Chunk = başlık bölümü; **kod bloğu asla bölünmez**; `heading_path` breadcrumb olarak indekste.
- Aynı sayfada yinelenen başlıklar (`Example`, `Usage`) `#example-2` gibi benzersiz anchor alır; böylece `ON CONFLICT DO NOTHING` bölüm kaybetmez.
- Yeniden ingest idempotent: `(library, version)` chunk'ları silinip yeniden yazılır.
- `--append`: yeni kütüphane için `INSERT OR IGNORE` + hazır `versions` satırı kullanır; `DELETE`/`SELECT COUNT` yapmaz. Aynı komut tekrar çalıştırılabilir (chunk key'leri `INSERT OR IGNORE`).
- Apple SwiftUI/SwiftData bir git repo'su değil: `docc` kaynağı `developer.apple.com/tutorials/data` altındaki resmî DocC JSON'unu crawl eder.

### Rust ve Go ekosistemi

| Dil | Kütüphane | Resmî kaynak | Sürüm kaynağı |
|---|---|---|---|
| Rust | Tokio | `tokio-rs/website` → `content/tokio` | crates.io `tokio` |
| Rust | Axum | `tokio-rs/axum` → `axum/src/docs` | crates.io `axum` |
| Rust | Actix Web | `actix/actix-website` → `docs` | crates.io `actix-web` |
| Rust | Serde | `serde-rs/serde-rs.github.io` → `_src` | crates.io `serde` |
| Rust | SQLx | `launchbadge/sqlx` → README/FAQ/lib.md/examples | crates.io `sqlx` |
| Go | Gin | `gin-gonic/website` → `src/content/docs/en` | GitHub tags `gin-gonic/gin` |
| Go | Fiber | `gofiber/fiber` → `docs` | GitHub tags `gofiber/fiber` |
| Go | Echo | `labstack/echox` → `site/src/content/docs` | GitHub tags `labstack/echo` |
| Go | GORM | `go-gorm/gorm.io` → `pages/{docs,gen,cli}` | GitHub tags `go-gorm/gorm` |
| Go | Cobra | `spf13/cobra` → `site/content` | GitHub tags `spf13/cobra` |

İngilizce içerik alınır; Echo/Gin/GORM'un çeviri ağaçları include glob'larıyla dışarıda kalır.
Rust tarafında resmî API referansı rustdoc olduğu için Tokio/Serde/SQLx/Actix Web
kayıtları rehber + README düzeyindedir; imza araması docs.rs'e düşer.

### Frontend, AI/ML, mobil, masaüstü ve medya (yeni)

| Alan | Kütüphaneler | Resmî kaynak / not |
|---|---|---|
| UI / CSS | Tailwind CSS, shadcn/ui, Radix UI | tailwindcss.com `src/docs`; shadcn `apps/v4/content/docs`; radix `data/primitives/docs` |
| React state & veri | TanStack Router, Redux Toolkit (Zustand ve TanStack Query zaten vardı) | TanStack router docs; RTK docs |
| Animasyon / 3D | Motion (Framer Motion), Three.js, React Three Fiber | Motion monorepo README'leri; three.js `docs/pages/*.html.md`; R3F docs |
| Şema / API | Zod, Pydantic v2, tRPC | Zod `packages/docs/content`; Pydantic `docs`; tRPC `www/v11/docs` |
| Auth | Auth.js (NextAuth v5), Clerk, Better Auth | Auth.js `docs/pages`; Clerk docs mirror; Better Auth docs |
| Mobil / masaüstü | SwiftUI, SwiftData, Jetpack Compose, Expo, Tauri v2, Avalonia UI | Apple DocC JSON; Google compose-samples README'leri; Expo `docs/pages`; Tauri v2 docs; Avalonia docs |
| Ödeme | Stripe Node.js SDK, Stripe React SDK | stripe-node README; react-stripe-js README + docs |
| Edge / altyapı | Cloudflare Workers (Wrangler), Hono, Docker Compose, Kubernetes | cloudflare-docs `content/docs/workers`; hono `docs`; docker/docs Compose; kubernetes/website |
| Veri katmanı | Supabase, SQLAlchemy 2.0, Alembic, Mongoose, Firebase JS SDK | Supabase `apps/docs/content`; SQLAlchemy/Alembic reStructuredText; Mongoose docs; Firebase package README'leri |
| AI SDK / orkestrasyon | Vercel AI SDK, LangChain, LangGraph, LlamaIndex, OpenAI, Anthropic, Google Gen AI, MCP | Vercel `content/docs`; LangChain unified docs; LlamaIndex framework docs; SDK README/reference; MCP docs + spec |
| Yerel model / inference | Ollama, vLLM, llama.cpp, llama-cpp-python, Transformers, Diffusers | Ollama `docs`; vLLM `docs`; llama.cpp `docs`; HF `docs/source/en` |
| Doküman işleme | Docling, Unstructured, PyMuPDF (fitz) | Docling `docs`; Unstructured Python client docs; PyMuPDF RST |
| Ses / video | LiveKit Agents, Deepgram SDK, ElevenLabs SDK, FFmpeg | LiveKit README/examples/plugins; Deepgram reference; ElevenLabs reference; FFmpeg Texinfo |

Kataloğa **54 yeni kayıt** eklendi. Bunların 52'si sıfırdan `--append` ile
yazıldı (48 git-repo kaynağı + SwiftUI/SwiftData DocC + Ollama JS/Python SDK). Tailwind ve Stripe Node
satırları indekste zaten bulunduğu için yeniden yazılmadı; Tailwind'in eksik
chunk'ları append ile tamamlandı, Stripe Node içeriği chunk-key doğrulamasıyla
kontrol edildi. Stripe Node sürümü `pending` kaldıysa
`scripts/d1-maintenance.sql` bunu `ready` yapar; yeni sürümler için normal
`--all` ingest'i kullanılır.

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
(`deepseek-v4.1-flash`) sadece editio skill'i + `editio` CLI ile çalıştırır ve
yanıtın güncel API'yi içerdiğini doğrular; ayrıca indekste olmayan kütüphane
sorusunda uydurmadığını kontrol eder.

Arama hattı: FTS5 `bm25` + **OR retrieval → coverage rerank** (kimlik ağırlığı,
başlık eşleşmesi, imza bonusu), sayfa-yolu bonusu, changelog/upgrade cezası,
camelCase prefix eşleşmesi (`"rest"*` → `@RestController`).

### Canlı doğrulama (54/54)

Production D1'in tam kopyası `editio-verify.pettakip.workers.dev` üzerinde
çalıştırıldı (DOTSSOFTWARE hesabı, ayrı D1 kotası):

```
STATS  libraries=109 versions=109 chunks=131004
verify:new → 54/54 ok, 0 failed
Tailwind 4.3.5 ready (1.128 chunk)
Stripe Node 23.2.0 ready (37 chunk)
SwiftUI latest ready (749 chunk)
```

`editio-verify` read-only doğrulama kopyasıdır (admin token yok). Üretim servisi
`editio-api.dotsyazilim1.workers.dev` aynı veriyi okur; D1 ücretsiz planının
günlük okuma kotası dolduğunda 00:00 UTC'ye kadar 500 döner. Cron 00:07 UTC'de
bakımı çalıştırır.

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
| CC-BY-SA-4.0 | Serde | share-alike: serde.rs rehber metni |
| MIT / Apache-2.0 / BSD | Next.js, Node, Angular, Svelte, Astro, Rust, Go, Tokio, Axum, Actix Web, SQLx, Gin, Fiber, Echo, GORM, Cobra, Swift, Groovy, NASM, shadcn/ui, Radix, TanStack, Redux, Motion, Three.js, R3F, Zod, Pydantic, tRPC, Auth.js, Clerk, Better Auth, Expo, Tauri, Avalonia, Stripe, Cloudflare, Hono, Docker, Kubernetes, Supabase, SQLAlchemy, Alembic, Mongoose, Firebase, AI SDK, LangChain, LangGraph, LlamaIndex, OpenAI, Anthropic, Google Gen AI, MCP, Ollama, vLLM, llama.cpp, Transformers, Diffusers, Docling, PyMuPDF, LiveKit, Deepgram, ElevenLabs | serbest |
| Proprietary docs | Tailwind CSS docs sitesi, Apple SwiftUI/SwiftData DocC | metin kamuya açık ama açık lisanslı değil; atıf + kaynak URL korunur |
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
wr-context7 d1 execute DB -c worker/wrangler.toml --remote --file=./schema.sql   # ilk kurulum
cd worker && wr-context7 deploy
printf '%s' "$ADMIN_TOKEN" | wr-context7 secret put ADMIN_TOKEN
```

- Hesap: `CONTEXT7_CF_ACCOUNT_ID` (`wr-context7`) — ortak Cloudflare hesap wrapper'ı, uygulama adı değil.
- D1: `editio` → `94398566-c24e-43fd-86e7-e5e42cd6760e` (Cloudflare'da adı `editio`; komutlar `DB` binding'i + `database_id` ile çalışır)
- Worker: `editio-api` → <https://editio-api.dotsyazilim1.workers.dev>
- Doğrulama worker'ı: `editio-verify` → <https://editio-verify.pettakip.workers.dev>
- Secret: `ADMIN_TOKEN` (yalnızca ingest için). Public okuma anahtarsız.
- Opsiyonel: `EDITIO_API_KEY` secret'ı set edilirse tüm okuma uçları Bearer ister.
  Daha önce `DOCS_API_KEY` set edildiyse yeni adla yeniden set edilmeli.
- D1 ücretsiz planı **günlük satır okuma** kotasına sahiptir. Kota dolduğunda
  `SELECT`/`DELETE` içeren normal ingest ve tüm okuma uçları `D1_ERROR` döner;
  `--append` yalnızca `INSERT` yaptığı için yeni kütüphaneleri yazmaya devam eder.
  Kota sıfırlandıktan sonra `/v1/stats` ile doğrulanır; `versions.chunk_count`
  alanı append yazımında istemciden gelen toplam sayıyı taşır.
- Kota sıfırlandıktan sonra bir kez çalıştır:
  `npx wrangler d1 execute DB -c worker/wrangler.toml --remote --file=scripts/d1-maintenance.sql`
  (probe temizliği + yarım kalan `pending` sürümleri `ready` yapar).
  Tailwind/Stripe Node gibi önceden var olan kayıtlar için normal
  `node ingest/src/run.mjs --only tailwind,stripe/stripe-node --max-files 300`
  komutu içeriği tamamen tazeler.
- Worker cron'u `7 0 * * *` UTC'de aynı bakımı otomatik çalıştırır
  (`[triggers] crons`). Manuel tetikleme:
  `curl -X POST -H "x-admin-token: $ADMIN_TOKEN" https://editio-api.dotsyazilim1.workers.dev/v1/admin/maintenance`
- Kota sıfırlandıktan sonra 54 yeni kaynağı canlı doğrula:
  `npm run verify:new` (her kütüphane için örnek sorgu + `quality` + section sayısı).
  Yerel denemek için: `npm run verify:new -- --api http://127.0.0.1:8788 --only swiftui,pydantic`.

## Dizinler

```
schema.sql              D1 şeması + FTS5 + trigger'lar
docs-sources.json       118 kaynak kataloğu
worker/src/index.ts     API (routing, FTS, rerank, normalization, sürüm çözümleme, cache, append ingest, cron bakımı)
worker/wrangler.verify.toml  ayrı D1 kopyasıyla canlı doğrulama deploy'u
ingest/src/             versions · source (sparse clone) · docc · parse · push · run · merge-catalog · eval
cli/bin/editio.mjs       CLI (zero-dep)
cli/skills/editio/       agent skill şablonu
scripts/probe.mjs       katı sıralama ölçümü
scripts/check-format.mjs biçim/lint kontrolü
scripts/agent-test.mjs  uçtan uca ajan testi
scripts/verify-new-libraries.mjs  54 yeni kaynağın canlı doğrulaması
scripts/d1-maintenance.sql        kota sonrası D1 bakımı (cron aynısını çalıştırır)
```

## Bilinen sınırlar

- Kütüphane başına **tek sürüm** indekslenir (upstream varsayılan dal). Eski
  major sürüm için `--version 15` istersen `match=latest` döner ve skill bunu
  söyler. Çoklu sürüm için ingest tarafında sürüm başına ayrı yazım gerekir.
- **Go stdlib referansı yok**: `golang/website` sadece rehber/tutorial içerir,
  `net/http` gibi paket referansları indekste değil. Böyle durumlarda
  `quality=weak` döner ve ajan resmî dokümana yönlendirir.
- **Rust API referansı sınırlı**: Tokio, Serde, SQLx ve Actix Web'in resmî API
  referansı rustdoc'tur (docs.rs); indekste rehber/README bölümleri vardır.
  Axum'un `axum/src/docs` markdown rehberleri ve Go framework'lerinin API
  sayfaları indekse girer.
- **Tailwind ve Apple dokümanları açık lisanslı değil**: Tailwind docs repo'su
  "not open-source" diyor, Apple DocC metni Apple'a aittir. İndekste yalnızca
  kaynak URL + kısa bölümler tutulur; lisans alanı bunu açıkça işaretler.
- **Motion/Stripe/Firebase/Deepgram/ElevenLabs/Unstructured**: ürün dokümanlarının
  tam kaynağı public değil; resmî repo README + generated reference + examples
  indekslenir. Bu kayıtlarda kapsam ilgili sitedeki tam dokümandan dardır.
- **Eval seti eski 21 sorguyu kapsıyor**: yeni 52 kaynak için `probe.mjs` /
  `eval.mjs` sorguları henüz genişletilmedi; sıralama regresyonu için ilgili
  kütüphanelerden örnek API soruları eklenmeli.
- Katalog 118 kütüphane; bunlardan **109'u indekste**. Rust/Go'nun 9 kaydı
  (Tokio, Axum, Actix Web, Serde, SQLx, Gin, Fiber, Echo, GORM)
  katalogda var ama bu turda ingest edilmedi. Katalogda olmayan popüler
  kütüphaneler `docs-sources.json`'a eklenip yeniden ingest edilmedikçe bulunmaz.
