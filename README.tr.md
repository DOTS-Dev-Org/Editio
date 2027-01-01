<p align="center">
  <img src="assets/logo.svg" width="112" height="112" alt="Editio logosu">
</p>

# editio

<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/EN-English-2ea44f?style=for-the-badge"></a>
  <a href="README.tr.md"><img alt="Türkçe" src="https://img.shields.io/badge/TR-T%C3%BCrk%C3%A7e-d73a49?style=for-the-badge"></a>
</p>

Sürüm farkındalıklı doküman servisi: ajan çalıştırdığı sürümü söyler, editio o
sürümün bölümlerini kaynağıyla döndürür — sessizce `latest` dönmez. Skill
kullanıcıya dönüktür (CLI yalnızca kurulum aracıdır); indeks D1'de (FTS5)
inşa edilir, arama tamamen CDN paketleri üzerinde istemcide koşar — Worker'ın
public URL'i yoktur, yalnızca günlük bakım cron'unu çalıştırır.

Adı Latince *editio* (basım/edisyon): her yanıt hangi edisyondan geldiğini taşır.

- Tanıtım sayfası: <https://editio.dots.net.tr>
- Public API yok (kalıcı kural, bir daha açılmayacak: her public Worker isteği reddedilse bile ücretli; Worker yalnızca günlük cron çalıştırır). Skill statik CDN paketlerini okur (sıfır D1 okuması); ingest D1'e doğrudan Cloudflare REST API ile yazar. Yerel Worker geliştirme yalnızca: `cd worker && npx wrangler dev`.
- İletişim / destek: <supporteditio@dots.net.tr>
- Kapsam: **135 kütüphane** kataloğu; Rust/Go, frontend (Tailwind, shadcn/ui, Radix, TanStack Router, Redux Toolkit, Motion, Three.js, R3F, Zod), AI/ML (LangChain, LangGraph, LlamaIndex, OpenAI/Anthropic/Google SDK, MCP, Ollama, vLLM, llama.cpp, Transformers, Diffusers, Docling, Unstructured, PyMuPDF), mobil/masaüstü (SwiftUI, SwiftData, Jetpack Compose, Expo, Tauri, Avalonia), backend/altyapı (tRPC, Auth.js, Clerk, Better Auth, Stripe, Cloudflare Workers, Hono, Docker Compose, Kubernetes, Supabase, SQLAlchemy, Alembic, Mongoose, Firebase) ve medya (LiveKit Agents, Deepgram, ElevenLabs, FFmpeg) dahil
- İndeks: **135 kütüphane · 142 sürüm · ~194K section · ~162 MB** — tamamı `editio` hesabındaki D1'de. Canlı durum: <https://editiocdn.dots.net.tr/stats.json>. Günlük tazeleme: GitHub Actions `refresh-index` (bkz. "Günlük tazeleme").
- İstemci: `SKILL.md` + `scripts/editio_search.py` (CDN paketleri, lokal arama); `editio` CLI yalnızca kurulum (`setup`/`config`) içindir, veri sorgusu yapmaz
- Kalite: 21 soruluk eval → **top-1 %90 (19/21), top-5 %100**; probe (16 katı API durumu) → **top-1 %100 (16/16), top-5 %100** (2026-12-11 canlı koşular)

<details>
<summary><strong>Mimari, backend ve CDN detayları</strong></summary>

- Assembly: resmî **NASM** manual kaynağı (`netwide-assembler/nasm`, BSD-2-Clause)
- Backend: D1 (SQLite **FTS5**, harici içerik tablosu) + günlük bakım cron'lu Worker (public URL yok, `workers_dev = false`, `preview_urls = false`) — AI Search yok, sıfır vektör maliyeti
- CDN: `editiocdn.dots.net.tr` → R2 `editio-cdn` (`dots.net.tr` zone'unun hesabı). Statik `catalog.json`/`stats.json` + kütüphane başına immutable paketler (`packs/<10hex>.gz`, 135 paket ~60 MB; kütüphane başına tek paket — tutulan eski sürümler aynı paketin içinde `versions[]` olarak taşınır, WAF allowlist kütüphane başına tek dosya kalır). Cache Rules: katalog 1 saat, paketler 1 yıl. Upload katalog/stats/sig'i origin'de `max-age=300` ile yazar; `dots.net.tr` zone'unun Browser Cache TTL ayarı (8 saat) tarayıcıya giden katalog başlığını `max-age=28800`'e yükseltir ve edge Cache Rule katalog+stats'i 1 saat tutar, o yüzden tarayıcı demosu kataloğu 8 saate kadar eski görebilir (skill kendi TTL'ini kullanır, etkilenmez). Katalog kendini doğrular: imzası `_sig` olarak gömülüdür (atomic) — eski bir edge kaydı yalnızca daha eski geçerli bir katalogdur, yeni bir `.sig` dosyasıyla asla skew yapamaz (`.sig` yalnızca eski istemciler içindir). WAF allowlist (`scripts/cdn-guard.mjs`, `upload-cdn.sh` her publish'te katalogdan önce günceller): CDN host'unda yalnızca query'siz `GET` + `/catalog.json`, `/stats.json` ve yeni/canlı katalogdaki paket yolları geçer; HEAD, query string ve bilinmeyen path 403 — cache'i atlayıp R2 Class B faturası üretemezler. Free planda regex yok ve kural ifadesi 4096 karakterle sınırlı, bu yüzden paket adları kısa hash (paketler yalnızca hash ile eşleşir: yeni + canlı toplam ~280 paket sığar, %85'te uyarı). `MIVO_CF_API_TOKEN` Zone WAF Edit yetkisi ister; istemci katalog cache'i de 1 saat (günlük yeniden build ile uyumlu). CORS: `dots.net.tr` response header kuralı CDN host'una `Access-Control-Allow-Origin: *` ekler (site demosu tarayıcıdan okur). Skill (`editio_search.py`) aramayı istemcide yapar; Worker/D1 skill'in okuma yolunda değildir — skill'de API fallback tasarımı gereği yoktur (reddedilen public Worker isteği yine ücretlidir — bu yüzden public URL yok). Publish best-effort cache purge ile biter (`scripts/upload-cdn.sh`); Zone Cache Purge yetkisi yoksa yeni katalog 1 saatlik edge TTL içinde görünür olur. Yenileme: günlük workflow'da otomatik (`scripts/build-cdn.mjs --seed-from-cdn` + `scripts/upload-cdn.sh`), manuel de aynı komutlarla

```
GitHub docs repos
      │  ingest/  (sparse git clone → heading sectioning → D1 REST batch, token'lı)
      ▼
D1  chunks + chunks_fts (bm25)   versions   libraries/aliases   (+ Worker cron: günlük bakım)
      │  scripts/build-cdn.mjs + upload-cdn.sh (günlük, değişenler)
      ▼
CDN (R2 + edge cache + WAF allowlist)  catalog.json · stats.json · packs/<hash>.gz
      │
      ▼
SKILL.md + editio_search.py  ──►  agent  (lokal arama)     editio_web demo (tarayıcıda arama)
```

</details>

## Hızlı başlangıç

> npm'de `@dots_software/editio` olarak yayınlı (bin adı `editio` kalır;
> CLI yalnızca kurulum içindir — `setup`/`config`, veri sorgusu yok):

```bash
npm i -g @dots_software/editio            # npm (önerilen)
# npm i -g github:DOTS-Dev-Org/editio       # alternatif: GitHub'dan
# npm pack && npm i -g ./dots_software-editio-1.0.2.tgz  # checkout'tan tarball
# npm link                                  # geliştirme (repo kökünden)

editio setup                        # skill'i + scriptleri claude/opencode/agents'e kurar (global)
editio setup --target cursor        # Cursor: bulunulan projeye .cursor/rules/editio.mdc yazar
editio uninstall                    # kurulu skill'leri, ~/.editio config + CDN önbelleğini siler
```

Gereksinim: Node 18+ (kurulum) ve Python 3.8+ (`python3`/`python`, skill script'i);
Python yoksa `setup` uyarır.

`npm i -g ...` → `editio setup`. Veri sorguları CLI'dan değil, kurulan skill'in
scriptlerinden gider.

Kullanım (skill scriptleri; CLI veri sorgusu yapmaz — eski `library/docs/versions/search/stats` komutları kaldırıldı):

```bash
python3 ~/.claude/skills/editio/scripts/editio_search.py resolve "next.js"          # -> /vercel/next.js
python3 ~/.claude/skills/editio/scripts/editio_search.py docs "/vercel/next.js" "proxy middleware"
python3 ~/.claude/skills/editio/scripts/editio_search.py versions "/vercel/next.js"
```

`editio setup` sonrası ajan, kütüphane sorusunda doğrudan `docs` çağırır
(kütüphane id'si veya net ad); `resolve` yalnızca `library_not_found` ya da belirsizlikte. Skill metni: [`cli/skills/editio/SKILL.md`](cli/skills/editio/SKILL.md).

## Skill çıktısı

Public HTTP API yok (kalıcı kural: Worker'ın public adresi kapalı kalır).
Aynı JSON şekli, CDN paketlerinde lokal arama yapan `editio_search.py
resolve|docs|versions` ile üretilir (daha yalın bölüm şekli:
`title`/`anchor`/`url`/`content`/`truncated` + ortak `url_base`);
Worker'ın `/v1/*` uçları (aşağıdaki tam bölüm şekli) yalnızca yerel
`wrangler dev` ile koşar. Skill'de API fallback tasarımı gereği yoktur:
CDN kapalıysa hata verilir, ajan resmî dokümana düşer.

`docs` yanıtı sürüm sözleşmesini her zaman taşır:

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
kapsamıyor, ajan resmî dokümana düşmeli. Örnek: hiçbir indeksli bölümün
kapsamadığı bir konu (örn. 135 kütüphanelik katalog dışı bir kitabın API'si)
`weak`/`none` döner.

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

<details>
<summary><strong>Ingestion ve günlük tazeleme — operasyon detayları</strong></summary>

## Ingestion

```bash
export EDITIO_CF_API_TOKEN=... EDITIO_CF_ACCOUNT_ID=...   # .env.ingest — D1 Edit + Account Analytics Read
# Her kütüphaneden önce bu ayki D1 yazımı analytics'ten okunur; 40M satırı
# (dahil 50M'nin %80'i) geçerse ingest durur (EDITIO_D1_WRITE_BUDGET).
node ingest/src/run.mjs --list
node ingest/src/run.mjs --only typescript,react --max-files 40
node ingest/src/run.mjs --all --max-files 250 --concurrency 4

# Yeni kütüphaneleri D1 okuma kotasını yakmadan ekle (salt INSERT, DELETE/SELECT yok)
node ingest/src/run.mjs --append --only tailwind,shadcn,swiftui --max-files 300

# Hangi kataloğun geride olduğunu gör (registry sürümü / HEAD sha karşılaştırması)
node ingest/src/check-stale.mjs [--only next.js,react]
```

### Günlük tazeleme

GitHub Actions workflow'u `.github/workflows/ingest.yml` her gün 03:23 UTC'de
(`refresh-index`) `check-stale.mjs` ile geride kalanları bulur ve yalnızca
onları yeniden ingest eder. Kurulum: repoda `EDITIO_CF_API_TOKEN` (D1 Edit +
Account Analytics Read) ve `EDITIO_CF_ACCOUNT_ID` secret'ları
(`.env.ingest` ile aynı değerler); isteğe bağlı `INGEST_LIMIT` repo variable'ı
günlük kütüphane sayısını sınırlar (varsayılan 25). `check-stale.mjs` stale
kütüphaneleri en eski indeksli önce sıralar; limit aşılırsa kalanlar ertesi
gün işlenir.
Sürüm etiketi olmayan (HEAD/branch snapshot) kaynaklarda 7 günden yeni indeks,
HEAD oynamış olsa bile stale sayılmaz; yeniden ingest kütüphane başına haftada
en fazla bir kez olur.

Ingest'in hemen ardından workflow CDN'i de tazeler: `build-cdn.mjs
--seed-from-cdn` canlı paketleri indirip yalnızca sürümü değişen
kütüphaneleri D1'den yeniden export eder, `upload-cdn.sh` paketleri +
kataloğu (son) R2'ye yükler. Publish adımları yalnızca o gün ingest bir şey
değiştirdiyse çalışır; değişim olmayan günlerde tüm paketleri yeniden yüklemek
israftır. Önceki günkü başarısız publish, Pazartesi 04:23 UTC'deki haftalık
self-heal koşusunda (veya manuel `workflow_dispatch` ile) kendini iyileştirir. Gerekli ek secret'lar (yerel multi-account bootstrap'taki
değerlerle aynı isimler): `EDITIO_CF_API_TOKEN` / `EDITIO_CF_ACCOUNT_ID`
(editio hesabı, D1 okuma) ve `MIVO_CF_API_TOKEN` / `MIVO_CF_ACCOUNT_ID`
(CDN hesabı, R2 yazma + Zone WAF Edit). Secret'lar yoksa CDN adımları `::warning::` ile
atlanır, ingest yine başarılı sayılır — CDN'in güncelliğini workflow
logundan takip et.

Etiketleme kuralı: sürüm tag'i doküman reposunun kendisinde varsa içerik o
tag'den çekilir ve registry sürümüyle etiketlenir; yoksa içerik doküman
`HEAD`'inden alınır ve `snapshot-<commit>` olarak etiketlenir; DocC
`snapshot-<tarih>`. Her `/v1/docs` yanıtı `indexed_at` + `source_commit`
taşır; 14 günden eski snapshot'ı skill/ajan kullanıcıya bildirir (bkz. `cli/skills/editio/SKILL.md`).

Yeniden publish kuralı: sıfır chunk üreten bir ref publish edilmez; önceki
indeks korunur ve run fail olur.

- `docs-sources.json` → 135 kayıt, tamamı (`/cloudflare/d1`, `/cloudflare/kv`, `/cloudflare/r2` dahil) CDN kataloğunda indeksli: `repo`, `docsPath`, `include` glob, lisans, `versionSource`. Altı kayıt git ağacı yerine web crawl'dır (`/golang/std` pkg.go.dev'den, `/docs.rs/*` tokio/axum/serde/actix-web/sqlx rustdoc'u — bkz. `ingest/src/crawl.mjs`).
- `versionSource`: npm, pypi, crates, nuget, maven, packagist, rubygems, github-tags, static.
- Parse: Markdown/MDX, reStructuredText, AsciiDoc, DocBook (XML/SGML), Texinfo, POD, RDoc, NASM (`.src`), **HTML (TypeDoc/three.js)**, **Apple DocC JSON**.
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

</details>

<details>
<summary><strong>Kalite ölçümü ve canlı doğrulama — detaylar</strong></summary>

## Kalite ölçümü

> Önkoşul: `eval`/`probe`/`check-format`/`verify:new` için `cd worker && npx wrangler dev` çalıştır (scriptler varsayılanı `http://localhost:8787`; public API yok). `test-cdn-search.py` canlı CDN'den indirir, `sql-check.mjs` yereldir.

```bash
node ingest/src/eval.mjs       # 21 sorgu, top-K (gevşek: doğru sayfa üst sıralarda mı)
node scripts/probe.mjs         # 16 sorgu, katı: API imza bölümü top-1'de mi
python3 scripts/test-cdn-search.py  # aynı 16 sorgu lokal CDN aramasında (/golang/std HandleFunc + /docs.rs/tokio spawn durumları dahil)
node scripts/check-format.mjs  # 26 sorgu x en fazla 6 bölüm: fence dengesi, RST/MDX artığı
node --no-warnings scripts/sql-check.mjs   # worker SQL'i yerel SQLite+FTS5'te doğrular
OPENCODE_API_KEY=... node scripts/agent-test.mjs   # uçtan uca ajan testi
```

```
PASS    /vercel/next.js            proxy middleware request headers   Modifying downstream request headers
...
top-1: 19/21 (%90)
top-5: 21/21 (%100)
```

`probe.mjs` API şeklini ölçer (`useActionState(...)`, `defineProps()`,
`$state` gibi başlıklar top-1'de mi). `agent-test.mjs` gerçek bir modeli
(`deepseek-v4.1-flash`) sadece editio skill'i + `editio` CLI ile çalıştırır ve
yanıtın güncel API'yi içerdiğini doğrular; ayrıca indekste olmayan kütüphane
sorusunda uydurmadığını kontrol eder.

Arama hattı: FTS5 `bm25` + **OR retrieval → coverage rerank** (kimlik ağırlığı,
başlık eşleşmesi, imza bonusu), sayfa-yolu bonusu, changelog/upgrade cezası,
camelCase prefix eşleşmesi (`"rest"*` → `@RestController`).

### Canlı doğrulama

Doğrulama yerel Worker'a karşı yapılır (`cd worker && npx wrangler dev`, remote D1 binding, `http://localhost:8787`; script varsayılanı budur; public API yok):

```bash
npm run verify:new   # 54/54 ok — her yeni kütüphane için örnek sorgu + quality
npm run eval         # 19/21 top-1, 21/21 top-5 (2026-12-11)
npm run probe        # eğitim amaçlı geniş tarama (bilinen zayıf sorgular dahil)
```

`editio` hesabına taşıma sonrası doğrulama (2026-11-27): eski D1 ile yeni D1
birebir aynı — `libraries` 109, `versions` 109, `aliases` 581, `chunks` 131.003,
`chunks_fts` 131.003, toplam içerik 130.680.014 bayt, `SUM(chunk_count)`
131.003; 109 kütüphanenin tamamı satır sayısı ve bayt bazında eşleşiyor.

Eski `editio-verify` kopyası (DOTSSOFTWARE hesabı) emekliye ayrıldı; bakımı ve
ikinci D1 kotası gereksizdi. Cron 00:07 UTC'de production D1 üzerinde bakımı
çalıştırır.

</details>

## Sürüm politikası

1. `exact` → 2. `minor` (`5.9.x`) → 3. `major` (`5.x`) → 4. `latest`.
2. Tutma politikası: major başına en yeni indeksli sürüm tutulur, kütüphane
   başına en fazla 3 bucket (`push.mjs` içinde `KEEP_MAJOR_BUCKETS`;
   `snapshot-*` bir bucket sayılır ve her zaman slot kazanır); eski bucket'lar
   ingest retention sweep ile düşer. Sürüm etiketi yalnızca doküman tag'i
   içerikle eşleşiyorsa registry sürümüdür; aksi hâlde içerik HEAD'den gelir
   ve `snapshot-<commit>` etiketi taşır (bkz. "Günlük tazeleme"). Tam eski
   sürümü `node ingest/src/run.mjs --only <lib> --version <ver>` ile backfill'le.
3. Yanıt `available_versions` döndürür; skill/ajan farkı kullanıcıya bildirir.
   Her yanıt `indexed_at` + `source_commit` taşır; skill 14 günden eski snapshot'ta uyarır.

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

<details>
<summary><strong>Deploy ve dizin düzeni — operasyon detayları</strong></summary>

## Deploy

```bash
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...   # editio hesabı
npx wrangler d1 execute DB -c worker/wrangler.toml --remote --file=./schema.sql   # ilk kurulum
cd worker && npx wrangler deploy   # Worker (kapalı; yalnızca günlük cron, public URL yok)
```

- Hesap: `EDITIO_CF_ACCOUNT_ID`.
- D1: `editio` → `1f3a7fb8-7c3a-4d15-bc98-c18675f1133b` (komutlar `DB` binding'i + `database_id` ile çalışır)
- Worker: `editio-api` — public URL yok (`workers_dev = false`, `preview_urls = false`, kalıcı kural) + `7 0 * * *` cron'u. Dev scriptleri (`eval`, `probe`, `check-format`, `verify:new`) `--api <url>` kabul eder; yoksa yerel `cd worker && npx wrangler dev` (remote D1 binding) `http://localhost:8787` kullanılır.
- CDN yenileme (ingest sonrası):

  ```bash
  export CLOUDFLARE_API_TOKEN=$EDITIO_CF_API_TOKEN CLOUDFLARE_ACCOUNT_ID=$EDITIO_CF_ACCOUNT_ID
  node scripts/build-cdn.mjs && bash scripts/upload-cdn.sh   # upload scripti MIVO_CF_* env'ini eşler
  python3 scripts/test-cdn-search.py && python3 scripts/test-skill-fetch.py
  ```
- Site: `editio_web` repo'su, Pages projesi `editio` (aynı hesap) →
  <https://editio.dots.net.tr>. Özel alan adı CNAME'i `dots.net.tr` zone'unda.
- D1 ücretsiz planı **günlük 5M satır okuma + 100K satır yazma** kotasına sahiptir.
  Yeni kütüphane eklerken bu kotayı gözet.
  Kota dolduğunda okuma uçları `D1_ERROR` döner; 00:00 UTC'de sıfırlanır.
- Kota sıfırlandıktan sonra bir kez çalıştır:
  `npx wrangler d1 execute DB -c worker/wrangler.toml --remote --file=scripts/d1-maintenance.sql`
  (probe temizliği + yarım kalan `pending` sürümleri `ready` yapar).
  Tailwind/Stripe Node gibi önceden var olan kayıtlar için normal
  `node ingest/src/run.mjs --only tailwind,stripe/stripe-node --max-files 300`
  komutu içeriği tamamen tazeler.
- Worker cron'u `7 0 * * *` UTC'de aynı bakımı otomatik çalıştırır
  (`[triggers] crons`). Manuel tetikleme: `scripts/d1-maintenance.sql` (yukarıdaki komut).
- Kota sıfırlandıktan sonra 54 yeni kaynağı canlı doğrula:
  `npm run verify:new` (her kütüphane için örnek sorgu + `quality` + section sayısı).
  Yerel denemek için: `npm run verify:new -- --api http://127.0.0.1:8788 --only swiftui,pydantic`.

## Dizinler

```
schema.sql              D1 şeması + FTS5 + trigger'lar
docs-sources.json       135 kaynak kataloğu (tamamı CDN'de indeksli; 6'sı web crawl)
.github/workflows/ingest.yml  günlük changed-only tazeleme (secret gerekli)
worker/src/index.ts     API (routing, FTS, rerank, normalization, sürüm çözümleme, cache, append ingest, cron bakımı)
ingest/src/             versions · source (sparse clone + ref çözümü) · docc · crawl (pkg.go.dev/docs.rs) · parse · push · run · check-stale · merge-catalog · eval
cli/bin/editio.mjs       installer CLI (setup/config; veri sorgusu yok)
cli/skills/editio/       agent skill şablonu
scripts/probe.mjs       katı sıralama ölçümü
scripts/check-format.mjs biçim/lint kontrolü
scripts/agent-test.mjs  uçtan uca ajan testi
scripts/verify-new-libraries.mjs  54 yeni kaynağın canlı doğrulaması
scripts/build-cdn.mjs   D1 -> CDN paket/katalog exportu (atomic gömülü `_sig`)
scripts/upload-cdn.sh   changed-only R2 yükleme (paketler -> katalog/stats -> sig)
scripts/cdn-guard.mjs   WAF allowlist güncelleyici (upload-cdn.sh çalıştırır)
scripts/sql-check.mjs   worker SQL'inin lokal SQLite + FTS5'te kontrolü
scripts/test-*.py       CDN arama / skill-fetch / arama-kalitesi / sürüm-tespit testleri
scripts/deploy.sh, scripts/ingest.sh  lokal deploy / yeniden-ingest sarmalayıcıları
scripts/d1-maintenance.sql        kota sonrası D1 bakımı (cron aynısını çalıştırır)
```

</details>

## Bilinen sınırlar

- **Çoklu sürüm, sınırlı tutma**: ingest major başına en yeni sürümü tutar,
  en fazla 3 bucket (`push.mjs` içinde `KEEP_MAJOR_BUCKETS`; `snapshot-*` bir
  bucket sayılır ve her zaman slot kazanır). Tutulan sürüm isteği
  `match=exact` döner (örn. Next.js 15.5.29, 16.5.1'in yanında indeksli);
  düşmüş/indekssiz sürüm isteği minor→major→latest'e `match` etiketiyle düşer,
  asla sessizce. Sürüm backfill'i: `node ingest/src/run.mjs --only <lib> --version <ver>`
  (tam eşleşme yalnızca dokümantasyon reposu tag'i taşıyorsa; HEAD/dal içeriği
  dürüstçe `snapshot-<commit>` etiketlenir). Günlük workflow yalnızca en yeni
  hattı tazeler; eski major'lar günlük yeniden crawl edilmez, istek üzerine backfill'lenir.
- **Go stdlib referansı**: `/golang/std`, pkg.go.dev paket sayfalarını crawl eder
  (~185 internal-olmayan paket; imzalar + doküman yorumları). pkg.go.dev/std
  URL'leri sürüme pinli değildir, o yüzden etiket `snapshot-<tarih>`tir (DocC gibi
  dürüst etiket), `check-stale` haftada bir tazeler. Anlatı rehberi `/golang/website`'de kalır.
- **Rust API referansı (sınırlı)**: `/docs.rs/{tokio,axum,serde,actix-web,sqlx}`,
  docs.rs rustdoc'unu pinli crates.io sürümünde crawl eder (BFS derinlik 2,
  crate başına 120–180 sayfa, kaynak görünümleri hariç), mevcut rehber
  kayıtlarının yanına. Diğer crate'lerin rustdoc'u ve daha derin item ağaçları
  crawl edilmez; `quality=weak` o sorguları docs.rs/resmî dokümana yönlendirir.
- **Tailwind ve Apple dokümanları açık lisanslı değil**: Tailwind docs repo'su
  "not open-source" diyor, Apple DocC metni Apple'a aittir. İndekste yalnızca
  kaynak URL + kısa bölümler tutulur; lisans alanı bunu açıkça işaretler.
- **Motion/Stripe/Firebase/Deepgram/ElevenLabs/Unstructured**: ürün dokümanlarının
  tam kaynağı public değil; resmî repo README + generated reference + examples
  indekslenir. Bu kayıtlarda kapsam ilgili sitedeki tam dokümandan dardır.
- **Eval seti eski 21 sorguyu kapsıyor**: yeni 52 kaynak için `probe.mjs` /
  `eval.mjs` sorguları henüz genişletilmedi; sıralama regresyonu için ilgili
  kütüphanelerden örnek API soruları eklenmeli.
- CDN kataloğu 135 kütüphane / 142 sürüm; 135 `docs-sources.json` kaydının
  tamamı indeksli (2026-12-11 turu). Katalog dışı kütüphaneler indeksli değildir:
  `resolve` o durumda `indexed: false` + registry önerileri (npm/crates.io/PyPI
  homepage + repo) döner, ölü uç yerine resmî dokümana fallback verir. Kütüphane
  eklemek = yeni `docs-sources.json` kaydı + ingest (git sparse clone veya `crawl`
  kaynağı) + CDN rebuild.
- **Lokal arama Worker rerank'inin portu** (`editio_search.py`, alan
  ağırlıklı BM25F benzeri skor + aynı başlık/imza/sayfa sinyalleri):
  `test-cdn-search.py` ile ölçülür. Bilinen kalan sıkı-başlık miss'i API ile
  paylaşılır (Django "QuerySet filter"da `QuerySet` API bölümü `filter()`
  bölümünün önünde gelir). Sıralama sinyallerini değiştirirken iki
  implementasyonu da güncelle (`worker/src/index.ts` `runSearch` ↔
  `editio_search.py` `run_search`) ve her iki testi de koş.


## Sorumluluk reddi

"Olduğu gibi" sunulur, garanti verilmez. Hatalardan ve kullanımdan doğan zararlardan bakımını yapanlar sorumlu değildir. Resmî dokümana karşı doğrulayın — sorumluluk kullanıcıya aittir, kullanım riski kullanıcınındır.
