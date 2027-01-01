<p align="center">
  <img src="assets/logo.svg" width="112" height="112" alt="Editio logo">
</p>

# editio

<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/EN-English-2ea44f?style=for-the-badge"></a>
  <a href="README.tr.md"><img alt="Türkçe" src="https://img.shields.io/badge/TR-T%C3%BCrk%C3%A7e-d73a49?style=for-the-badge"></a>
</p>

Version-aware documentation service: the agent states the version it runs
against, editio returns that version's sections with their source — never
silently serving `latest`. The skill is the user-facing surface (the CLI is
only an installer); the index is built in D1 (FTS5) and search runs entirely
client-side over CDN packs — the Worker has no public URL and runs only its
daily maintenance cron.

The name is Latin *editio* (printing/edition): every response carries which
edition it came from.

- Landing page: <https://editio.dots.net.tr>
- No public API (permanent rule, never reopen: every public Worker request is billed even when rejected; the Worker runs only its daily cron). The skill reads static CDN packs (zero D1 reads); ingest writes to D1 directly over the Cloudflare REST API. Local Worker dev only: `cd worker && npx wrangler dev`.
- Contact / support: <supporteditio@dots.net.tr>
- Scope: **135-library** catalog; including Rust/Go, frontend (Tailwind, shadcn/ui, Radix, TanStack Router, Redux Toolkit, Motion, Three.js, R3F, Zod), AI/ML (LangChain, LangGraph, LlamaIndex, OpenAI/Anthropic/Google SDK, MCP, Ollama, vLLM, llama.cpp, Transformers, Diffusers, Docling, Unstructured, PyMuPDF), mobile/desktop (SwiftUI, SwiftData, Jetpack Compose, Expo, Tauri, Avalonia), backend/infrastructure (tRPC, Auth.js, Clerk, Better Auth, Stripe, Cloudflare Workers, Hono, Docker Compose, Kubernetes, Supabase, SQLAlchemy, Alembic, Mongoose, Firebase) and media (LiveKit Agents, Deepgram, ElevenLabs, FFmpeg)
- Index: **135 libraries · 142 versions · ~194K sections · ~162 MB** — all in D1 in the `editio` account. Live status: <https://editiocdn.dots.net.tr/stats.json>. Daily refresh: GitHub Actions `refresh-index` (see "Daily refresh").
- Client: `SKILL.md` + `scripts/editio_search.py` (CDN packs, local search); the `editio` CLI is only for installation (`setup`/`config`) and makes no data queries
- Quality: 21-query eval → **top-1 90% (19/21), top-5 100%**; probe (16 strict API cases) → **top-1 100% (16/16), top-5 100%** (2026-12-11 live runs)

<details>
<summary><strong>Architecture, backend & CDN details</strong></summary>

- Assembly: official **NASM** manual source (`netwide-assembler/nasm`, BSD-2-Clause)
- Backend: D1 (SQLite **FTS5**, external-content table) + Worker with a daily maintenance cron (no public URL, `workers_dev = false`, `preview_urls = false`) — no AI Search, zero vector cost
- CDN: `editiocdn.dots.net.tr` → R2 `editio-cdn` (the `dots.net.tr` zone's account). Static `catalog.json`/`stats.json` + immutable per-library packs (`packs/<10hex>.gz`, 135 packs ~60 MB; one pack per library — retained older versions ride inside the same pack as `versions[]`, so the WAF allowlist stays one file per library). Cache Rules: catalog 1 hour, packs 1 year. Upload writes catalog/stats/sig with `max-age=300` at the origin; the zone's Browser Cache TTL setting (8 hours) raises the browser-facing catalog header to `max-age=28800` and the edge Cache Rule holds catalog+stats for 1 hour, so the browser demo may see the catalog up to 8 hours stale (the skill uses its own TTL and is unaffected). The catalog is self-verifying: its signature is embedded as `_sig` (atomic), so a stale edge entry is simply an older valid catalog — it can never skew against a newer `.sig` file (kept only for legacy clients). WAF allowlist (`scripts/cdn-guard.mjs`, updated by `upload-cdn.sh` before the catalog on every publish): on the CDN host only query-less `GET` plus `/catalog.json`, `/stats.json` and pack paths from the new/live catalog pass; HEAD, query strings and unknown paths get 403 — they cannot bypass the cache and generate R2 Class B charges. The Free plan has no regex and the rule expression is capped at 4096 characters, so pack names are short hashes (packs are matched by hash alone: fits ~280, new + live together; warns at 85%). `MIVO_CF_API_TOKEN` needs Zone WAF Edit permission; the client catalog cache is also 1 hour (aligned with the daily rebuild). CORS: a `dots.net.tr` response-header rule adds `Access-Control-Allow-Origin: *` to the CDN host (the site demo reads from the browser). The skill (`editio_search.py`) searches client-side; Worker/D1 are not in the skill's read path — the skill has no API fallback by design (a rejected public Worker request is still billed, hence no public URL). Publish ends with a best-effort cache purge (`scripts/upload-cdn.sh`); without the Zone Cache Purge permission the new catalog becomes visible within the 1h edge TTL. Refresh: automatic in the daily workflow (`scripts/build-cdn.mjs --seed-from-cdn` + `scripts/upload-cdn.sh`), or manually with the same commands

```
GitHub docs repos
      │  ingest/  (sparse git clone → heading sectioning → D1 REST batch, token'd)
      ▼
D1  chunks + chunks_fts (bm25)   versions   libraries/aliases   (+ Worker cron: daily maintenance)
      │  scripts/build-cdn.mjs + upload-cdn.sh (daily, changed only)
      ▼
CDN (R2 + edge cache + WAF allowlist)  catalog.json · stats.json · packs/<hash>.gz
      │
      ▼
SKILL.md + editio_search.py  ──►  agent  (local search)     editio_web demo (browser search)
```

</details>

## Quick start

> Published on npm as `@dots_software/editio` (the bin name stays
> `editio`; the CLI is installer-only — `setup`/`config`, no data queries):

```bash
npm i -g @dots_software/editio            # npm (recommended)
# npm i -g github:DOTS-Dev-Org/editio       # alternative: from GitHub
# npm pack && npm i -g ./dots_software-editio-1.0.2.tgz  # tarball from a checkout
# npm link                                  # development (from the repo root)

editio setup                        # installs the skill + scripts for claude/opencode/agents (global)
editio setup --target cursor        # Cursor: writes .cursor/rules/editio.mdc in the current project
editio uninstall                    # removes installed skills, ~/.editio config + CDN cache
```

Requires Node 18+ (installer) and Python 3.8+ (`python3`/`python`, skill script);
`setup` warns if Python is missing.

`npm i -g ...` → `editio setup`. Data queries go through the installed
skill's scripts, not the CLI.

Usage (skill scripts; the CLI makes no data queries — the old
`library/docs/versions/search/stats` commands were removed):

```bash
python3 ~/.claude/skills/editio/scripts/editio_search.py resolve "next.js"          # -> /vercel/next.js
python3 ~/.claude/skills/editio/scripts/editio_search.py docs "/vercel/next.js" "proxy middleware"
python3 ~/.claude/skills/editio/scripts/editio_search.py versions "/vercel/next.js"
```

After `editio setup`, for a library question the agent calls `docs` directly
(library id or unambiguous name); `resolve` only on `library_not_found` or ambiguity. Skill text: [`cli/skills/editio/SKILL.md`](cli/skills/editio/SKILL.md).

## Skill output

There is no public HTTP API (permanent rule: the Worker's public address
stays closed). The same JSON shape is produced by `editio_search.py
resolve|docs|versions`, which searches CDN packs locally and returns a
leaner section shape (`title`/`anchor`/`url`/`content`/`truncated` plus a
shared `url_base`); the Worker's `/v1/*` endpoints (full section shape
below) run only locally via `wrangler dev`. The skill deliberately has
no API fallback: CDN down is a hard error with official-docs fallback.

The `docs` response always carries the version contract:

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

If `match != exact`, the skill must tell the user. Silently returning
`latest` is forbidden.

`quality` is the search's confidence in itself: `weak` → the index probably
does not cover this topic, the agent should fall back to the official docs.
Example: a query for a topic no indexed section covers (e.g. an API of a
library outside the 135-library catalog) returns `weak`/`none`.

`libraryId` is tolerant: `python` works instead of `/python/cpython`
(`resolved_from` appears in the response).

### Ranking (rerank)

FTS5 `bm25` candidates are re-ranked with these signals:

- **Identifier weight**: API names like `create_task`, `useActionState`,
  `$state` count 3× as much as plain words.
- **Title match**: sections whose title is the requested name
  (`` `useActionState(...)` ``, `filter()`, `$state`) are prominently
  promoted; a section whose title matches *exactly* always rises to first.
- Sections containing a **signature/definition line** (API reference) are
  promoted.
- Deep sub-headings, "How X works" / "X vs Y" narratives and
  changelog/migration pages are demoted.
- Title matching is applied independently of the bm25 base score so short
  but correct sections are not hit by bm25's length penalty.

### Presentation normalization

Whatever the source, the agent sees the same format (at serve time, no
re-ingest needed):

- RST `.. code-block:: python` / `::` literal blocks → ``` fenced block
- RST `.. function:: name(sig)` → fenced signature, body dedented
- RST roles (`:class:`X``, `:meth:`X``) → inline code
- MDX wrapper tags (`<DeepDive>`, `</Note>`) → dropped
- When long sections are cut, an open fence is closed

<details>
<summary><strong>Ingestion & daily refresh — operations details</strong></summary>

## Ingestion

```bash
export EDITIO_CF_API_TOKEN=... EDITIO_CF_ACCOUNT_ID=...   # .env.ingest — D1 Edit + Account Analytics Read
# Before each library, this month's D1 writes are read from analytics; past
# 40M rows (80% of 50M included) ingestion stops (EDITIO_D1_WRITE_BUDGET).
node ingest/src/run.mjs --list
node ingest/src/run.mjs --only typescript,react --max-files 40
node ingest/src/run.mjs --all --max-files 250 --concurrency 4

# Add new libraries without burning the D1 read quota (INSERT-only, no DELETE/SELECT)
node ingest/src/run.mjs --append --only tailwind,shadcn,swiftui --max-files 300

# See which catalogs lag behind (registry version / HEAD sha comparison)
node ingest/src/check-stale.mjs [--only next.js,react]
```

### Daily refresh

The GitHub Actions workflow `.github/workflows/ingest.yml` runs daily at
03:23 UTC (`refresh-index`): it finds lagging libraries with
`check-stale.mjs` and re-ingests only those. Setup: `EDITIO_CF_API_TOKEN`
(D1 Edit + Account Analytics Read) and `EDITIO_CF_ACCOUNT_ID` repo secrets
(same values as `.env.ingest`); the optional `INGEST_LIMIT` repo variable caps
the number of libraries per day (default 25). `check-stale.mjs` orders stale
libraries oldest-indexed first; past the limit, the rest are handled the next
day.
For sources without a version tag (HEAD/branch snapshots), an index younger
than 7 days is never considered stale even if HEAD moved; a library is
re-ingested at most once a week.

Right after ingest, the workflow also refreshes the CDN: `build-cdn.mjs
--seed-from-cdn` downloads the live packs and re-exports only
version-changed libraries from D1, `upload-cdn.sh` uploads the packs + catalog
(catalog last) to R2. Publish steps only run when that day's ingest changed
something; re-uploading every pack on no-change days is wasteful. A failed
publish from the previous day self-heals in the weekly Monday 04:23 UTC
self-heal run (or via manual `workflow_dispatch`). Additional required secrets
(same names as in the local multi-account bootstrap):
`EDITIO_CF_API_TOKEN` / `EDITIO_CF_ACCOUNT_ID` (editio account, D1 read) and
`MIVO_CF_API_TOKEN` / `MIVO_CF_ACCOUNT_ID` (CDN account, R2 write + Zone WAF
Edit). Without the secrets the CDN steps are skipped with a `::warning::` and
ingest still counts as successful — track CDN freshness in the workflow log.

Tagging rule: if the docs repo itself carries the version tag, content is
pulled from that tag and labelled with the registry version; otherwise content
comes from the docs `HEAD` and is labelled `snapshot-<commit>`; DocC uses
`snapshot-<date>`. Every `/v1/docs` response carries `indexed_at` +
`source_commit`; the skill/agent reports snapshots older than 14 days to the
user (see `cli/skills/editio/SKILL.md`).

Re-publish rule: a ref producing zero chunks is never published; the previous
index is kept and the run fails.

- `docs-sources.json` → 135 records, all 135 indexed in the CDN catalog (incl. `/cloudflare/d1`, `/cloudflare/kv`, `/cloudflare/r2`): `repo`, `docsPath`, `include` globs, license, `versionSource`. Six records are web crawls instead of git trees (`/golang/std` from pkg.go.dev, `/docs.rs/*` rustdoc for tokio/axum/serde/actix-web/sqlx — see `ingest/src/crawl.mjs`).
- `versionSource`: npm, pypi, crates, nuget, maven, packagist, rubygems, github-tags, static.
- Parse: Markdown/MDX, reStructuredText, AsciiDoc, DocBook (XML/SGML), Texinfo, POD, RDoc, NASM (`.src`), **HTML (TypeDoc/three.js)**, **Apple DocC JSON**.
- Chunk = heading section; **a code block is never split**; `heading_path` is stored in the index as a breadcrumb.
- Repeated headings on one page (`Example`, `Usage`) get unique anchors like `#example-2`, so `ON CONFLICT DO NOTHING` loses no sections.
- Re-ingest is idempotent: `(library, version)` chunks are deleted and rewritten.
- `--append`: for a new library it uses `INSERT OR IGNORE` + a pre-made `versions` row; it does no `DELETE`/`SELECT COUNT`. The same command can be re-run (chunk keys use `INSERT OR IGNORE`).
- Apple SwiftUI/SwiftData is not a git repo: the `docc` source crawls the official DocC JSON under `developer.apple.com/tutorials/data`.

### Rust and Go ecosystem

| Language | Library | Official source | Version source |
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

English content is ingested; the Echo/Gin/GORM translation trees stay out via
the include globs.
On the Rust side, since the official API reference is rustdoc, the
Tokio/Serde/SQLx/Actix Web records are guide + README level; signature
searches fall back to docs.rs.

### Frontend, AI/ML, mobile, desktop and media (new)

| Area | Libraries | Official source / note |
|---|---|---|
| UI / CSS | Tailwind CSS, shadcn/ui, Radix UI | tailwindcss.com `src/docs`; shadcn `apps/v4/content/docs`; radix `data/primitives/docs` |
| React state & data | TanStack Router, Redux Toolkit (Zustand and TanStack Query already existed) | TanStack router docs; RTK docs |
| Animation / 3D | Motion (Framer Motion), Three.js, React Three Fiber | Motion monorepo READMEs; three.js `docs/pages/*.html.md`; R3F docs |
| Schema / API | Zod, Pydantic v2, tRPC | Zod `packages/docs/content`; Pydantic `docs`; tRPC `www/v11/docs` |
| Auth | Auth.js (NextAuth v5), Clerk, Better Auth | Auth.js `docs/pages`; Clerk docs mirror; Better Auth docs |
| Mobile / desktop | SwiftUI, SwiftData, Jetpack Compose, Expo, Tauri v2, Avalonia UI | Apple DocC JSON; Google compose-samples READMEs; Expo `docs/pages`; Tauri v2 docs; Avalonia docs |
| Payments | Stripe Node.js SDK, Stripe React SDK | stripe-node README; react-stripe-js README + docs |
| Edge / infrastructure | Cloudflare Workers (Wrangler), Hono, Docker Compose, Kubernetes | cloudflare-docs `content/docs/workers`; hono `docs`; docker/docs Compose; kubernetes/website |
| Data layer | Supabase, SQLAlchemy 2.0, Alembic, Mongoose, Firebase JS SDK | Supabase `apps/docs/content`; SQLAlchemy/Alembic reStructuredText; Mongoose docs; Firebase package READMEs |
| AI SDK / orchestration | Vercel AI SDK, LangChain, LangGraph, LlamaIndex, OpenAI, Anthropic, Google Gen AI, MCP | Vercel `content/docs`; LangChain unified docs; LlamaIndex framework docs; SDK README/reference; MCP docs + spec |
| Local model / inference | Ollama, vLLM, llama.cpp, llama-cpp-python, Transformers, Diffusers | Ollama `docs`; vLLM `docs`; llama.cpp `docs`; HF `docs/source/en` |
| Document processing | Docling, Unstructured, PyMuPDF (fitz) | Docling `docs`; Unstructured Python client docs; PyMuPDF RST |
| Audio / video | LiveKit Agents, Deepgram SDK, ElevenLabs SDK, FFmpeg | LiveKit README/examples/plugins; Deepgram reference; ElevenLabs reference; FFmpeg Texinfo |

**54 new records** were added to the catalog. 52 of them were written from
scratch with `--append` (48 git-repo sources + SwiftUI/SwiftData DocC +
Ollama JS/Python SDK). The Tailwind and Stripe Node rows already existed in
the index so they were not rewritten; Tailwind's missing chunks were completed
via append, and Stripe Node content was verified by chunk-key checks. If the
Stripe Node version stayed `pending`, `scripts/d1-maintenance.sql` promotes it
to `ready`; for new versions use the normal `--all` ingest.

</details>

<details>
<summary><strong>Quality measurement & live verification — details</strong></summary>

## Quality measurement

> Prerequisite: for `eval`/`probe`/`check-format`/`verify:new`, run `cd worker && npx wrangler dev` locally (scripts default to `http://localhost:8787`; there is no public API). `test-cdn-search.py` downloads from the live CDN, `sql-check.mjs` is local.

```bash
node ingest/src/eval.mjs       # 21 queries, top-K (loose: is the right page in the top ranks)
node scripts/probe.mjs         # 16 queries, strict: is the API signature section top-1
python3 scripts/test-cdn-search.py  # the same 16 queries in local CDN search (incl. /golang/std HandleFunc + /docs.rs/tokio spawn cases)
node scripts/check-format.mjs  # 26 queries x up to 6 sections: fence balance, RST/MDX residue
node --no-warnings scripts/sql-check.mjs   # validates worker SQL on local SQLite+FTS5
OPENCODE_API_KEY=... node scripts/agent-test.mjs   # end-to-end agent test
```

```
PASS    /vercel/next.js            proxy middleware request headers   Modifying downstream request headers
...
top-1: 19/21 (90%)
top-5: 21/21 (100%)
```

`probe.mjs` measures the API shape (are headings like `useActionState(...)`,
`defineProps()`, `$state` top-1). `agent-test.mjs` runs a real model
(`deepseek-v4.1-flash`) with only the editio skill + `editio` CLI and verifies
the answer contains the current API; it also checks that the model does not
hallucinate for libraries missing from the index.

Search pipeline: FTS5 `bm25` + **OR retrieval → coverage rerank** (identifier
weight, title match, signature bonus), page-path bonus, changelog/upgrade
penalty, camelCase prefix matching (`"rest"*` → `@RestController`).

### Live verification

Verification runs against a local Worker at `http://localhost:8787`
(`cd worker && npx wrangler dev`, remote D1 binding; scripts default to
the local server — there is no public API):

```bash
npm run verify:new   # 54/54 ok — sample query + quality per new library
npm run eval         # 19/21 top-1, 21/21 top-5 (2026-12-11)
npm run probe        # broad scan for training purposes (including known weak queries)
```

Verification after the move to the `editio` account (2026-11-27): old D1 and
new D1 were identical — `libraries` 109, `versions` 109, `aliases` 581,
`chunks` 131,003, `chunks_fts` 131,003, total content 130,680,014 bytes,
`SUM(chunk_count)` 131,003; all 109 libraries matched by row count and bytes.

The old `editio-verify` copy (DOTSSOFTWARE account) was retired; maintaining
it and a second D1 quota was unnecessary. The cron runs maintenance on the
production D1 at 00:07 UTC.

</details>

## Version policy

1. `exact` → 2. `minor` (`5.9.x`) → 3. `major` (`5.x`) → 4. `latest`.
2. Retention: the newest indexed version per major line is kept, at most 3
   buckets per library (`snapshot-*` is one bucket and always keeps a slot);
   older buckets are dropped by the ingest retention sweep. A version label
   is the registry version only when the docs tag matches the content;
   otherwise content comes from HEAD and carries a `snapshot-<commit>` label
   (see "Daily refresh"). Backfill an exact older release with
   `node ingest/src/run.mjs --only <lib> --version <ver>`.
3. Responses return `available_versions`; the skill/agent reports differences
   to the user. Every response carries `indexed_at` + `source_commit`; the
   skill warns on snapshots older than 14 days.

## Source licenses

`docs-sources.json` carries an SPDX license per record. Highlights:

| License | Sources | Note |
|---|---|---|
| CC-BY-4.0 | TypeScript, React, Vue, Express, .NET, PowerShell, Kotlin | attribution required, commercial OK |
| CC-BY-SA-2.5 | MDN (JavaScript, HTML/CSS) | share-alike: derivative index under the same license |
| CC-BY-SA-4.0 | Serde | share-alike: serde.rs guide text |
| MIT / Apache-2.0 / BSD | Next.js, Node, Angular, Svelte, Astro, Rust, Go, Tokio, Axum, Actix Web, SQLx, Gin, Fiber, Echo, GORM, Cobra, Swift, Groovy, NASM, shadcn/ui, Radix, TanStack, Redux, Motion, Three.js, R3F, Zod, Pydantic, tRPC, Auth.js, Clerk, Better Auth, Expo, Tauri, Avalonia, Stripe, Cloudflare, Hono, Docker, Kubernetes, Supabase, SQLAlchemy, Alembic, Mongoose, Firebase, AI SDK, LangChain, LangGraph, LlamaIndex, OpenAI, Anthropic, Google Gen AI, MCP, Ollama, vLLM, llama.cpp, Transformers, Diffusers, Docling, PyMuPDF, LiveKit, Deepgram, ElevenLabs | free |
| Proprietary docs | Tailwind CSS docs site, Apple SwiftUI/SwiftData DocC | text is public but not openly licensed; attribution + source URL preserved |
| Standard C++ Foundation grant | C++ (Core Guidelines) | the ISO language reference (LaTeX, no license file) is not mirrored |
| GFDL-1.3 | GCC (C) | license text must be preserved |
| GPL / LGPL | WordPress, Nix, R | source-code license; docs text is separate |
| PostgreSQL | SQL (PostgreSQL manual) | |
| PHP-3.01 | PHP | DocBook XML |
| Ruby / Artistic | Ruby, Perl | |

Every response returns `license` + `source_url`. Sources with unclear
licensing are not indexed.

<details>
<summary><strong>Deploy & directory layout — operations details</strong></summary>

## Deploy

```bash
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...   # editio account
npx wrangler d1 execute DB -c worker/wrangler.toml --remote --file=./schema.sql   # first setup
cd worker && npx wrangler deploy   # worker (closed; daily cron only, no public URL)
```

- Account: `EDITIO_CF_ACCOUNT_ID`.
- D1: `editio` → `1f3a7fb8-7c3a-4d15-bc98-c18675f1133b` (commands run via the `DB` binding + `database_id`)
- Worker: `editio-api` — no public URL (`workers_dev = false`, `preview_urls = false`, permanent rule) plus the `7 0 * * *` cron. Dev scripts (`eval`, `probe`, `check-format`, `verify:new`) accept `--api <url>`; without it they target a local `cd worker && npx wrangler dev` (remote D1 binding) at `http://localhost:8787`.
- CDN refresh (after ingest):

  ```bash
  export CLOUDFLARE_API_TOKEN=$EDITIO_CF_API_TOKEN CLOUDFLARE_ACCOUNT_ID=$EDITIO_CF_ACCOUNT_ID
  node scripts/build-cdn.mjs && bash scripts/upload-cdn.sh   # the upload script maps the MIVO_CF_* env
  python3 scripts/test-cdn-search.py && python3 scripts/test-skill-fetch.py
  ```

- Site: the `editio_web` repo, Pages project `editio` (same account) →
  <https://editio.dots.net.tr>. The custom-domain CNAME lives in the
  `dots.net.tr` zone.
- The D1 free plan has a **daily 5M-row read + 100K-row write** quota. Keep it
  in mind when adding libraries.
  When the quota is exhausted, read endpoints return `D1_ERROR`; it resets at
  00:00 UTC.
- Run once after the quota resets:
  `npx wrangler d1 execute DB -c worker/wrangler.toml --remote --file=scripts/d1-maintenance.sql`
  (probe cleanup + promotes half-finished `pending` versions to `ready`).
  For pre-existing records like Tailwind/Stripe Node, the normal
  `node ingest/src/run.mjs --only tailwind,stripe/stripe-node --max-files 300`
  command fully refreshes the content.
- The Worker cron `7 0 * * *` UTC runs the same maintenance automatically
  (`[triggers] crons`). Manual trigger: `scripts/d1-maintenance.sql` (command
  above).
- After the quota resets, verify the 54 new sources live:
  `npm run verify:new` (sample query + `quality` + section count per library).
  To try locally: `npm run verify:new -- --api http://127.0.0.1:8788 --only swiftui,pydantic`.

## Directory layout

```
schema.sql              D1 schema + FTS5 + triggers
docs-sources.json       135-source catalog (all 135 indexed in the CDN; 6 are web crawls)
.github/workflows/ingest.yml  daily changed-only refresh (secrets required)
worker/src/index.ts     API (routing, FTS, rerank, normalization, version resolution, cache, append ingest, cron maintenance)
ingest/src/             versions · source (sparse clone + ref resolution) · docc · crawl (pkg.go.dev/docs.rs) · parse · push · run · check-stale · merge-catalog · eval
cli/bin/editio.mjs       installer CLI (setup/config; no data queries)
cli/skills/editio/       agent skill template
scripts/probe.mjs       strict ranking measurement
scripts/check-format.mjs format/lint check
scripts/agent-test.mjs  end-to-end agent test
scripts/verify-new-libraries.mjs  live verification of the 54 new sources
scripts/build-cdn.mjs   D1 -> CDN packs/catalog export (atomic embedded `_sig`)
scripts/upload-cdn.sh   changed-only R2 upload (packs -> catalog/stats -> sig)
scripts/cdn-guard.mjs   WAF allowlist updater (run by upload-cdn.sh)
scripts/sql-check.mjs   worker SQL check on local SQLite + FTS5
scripts/test-*.py       CDN search / skill-fetch / search-quality / version-detect tests
scripts/deploy.sh, scripts/ingest.sh  local deploy / re-ingest wrappers
scripts/d1-maintenance.sql        post-quota D1 maintenance (the cron runs the same)
```

</details>

## Known limits

- **Multiple versions, bounded retention**: ingest keeps the newest version
  per major line, at most 3 buckets (`KEEP_MAJOR_BUCKETS` in `push.mjs`;
  `snapshot-*` counts as one bucket and always keeps a slot). Asking for a
  retained version returns `match=exact` (e.g. Next.js 15.5.29 is indexed
  next to 16.5.1); requesting a dropped/unindexed version falls back
  minor→major→latest with `match` saying so — never silently. Backfill a
  release with `node ingest/src/run.mjs --only <lib> --version <ver>` (exact
  only when the docs repo carries the tag; HEAD/branch content is honestly
  labelled `snapshot-<commit>`). The daily workflow refreshes only the
  latest line; older majors are backfilled on demand, not re-crawled daily.
- **Go stdlib reference**: `/golang/std` crawls pkg.go.dev package pages
  (~185 non-internal packages; signatures + doc comments). pkg.go.dev/std
  URLs are not version-pinned, so the label is `snapshot-<date>` (honest,
  like DocC), refreshed weekly by `check-stale`. The narrative guide stays
  at `/golang/website`.
- **Rust API reference (bounded)**: `/docs.rs/{tokio,axum,serde,actix-web,sqlx}`
  crawl rustdoc from docs.rs at the pinned crates.io version (BFS depth 2,
  120–180 pages per crate, source-view excluded) next to the existing
  guide entries. Other crates' rustdoc and deeper item trees are not
  crawled; `quality=weak` still routes those to docs.rs/official docs.
- **Tailwind and Apple docs are not openly licensed**: the Tailwind docs repo
  says "not open-source", and Apple DocC text belongs to Apple. The index
  keeps only source URL + short sections; the license field marks this
  explicitly.
- **Motion/Stripe/Firebase/Deepgram/ElevenLabs/Unstructured**: the full source
  of the product docs is not public; the official repo README + generated
  reference + examples are indexed. Coverage for these records is narrower
  than the full docs on the respective sites.
- **The eval set covers the old 21 queries**: queries for the 52 new sources
  have not yet been added to `probe.mjs` / `eval.mjs`; sample API questions
  from those libraries should be added for ranking regression coverage.
- The CDN catalog has 135 libraries / 142 versions; all 135
  `docs-sources.json` records are indexed (2026-12-11 round). Libraries
  outside the catalog are not indexed: `resolve` then returns
  `indexed: false` plus registry suggestions (npm/crates.io/PyPI homepage +
  repository) for an official-docs fallback instead of a dead end. Adding a
  library = new `docs-sources.json` record + ingest (git sparse clone or a
  `crawl` source) + CDN rebuild.
- **Local search is a port of the Worker rerank** (`editio_search.py`,
  field-weighted BM25F-like score + the same title/signature/page signals):
  measured by `test-cdn-search.py`. The known remaining strict-title miss
  is shared with the API (in Django "QuerySet filter" the `QuerySet` API
  section precedes the `filter()` section).
  When changing ranking signals, update both implementations
  (`worker/src/index.ts` `runSearch` ↔ `editio_search.py` `run_search`) and
  run both tests.


## Disclaimer

Provided "as is", without warranty. The maintainers are not liable for errors or damages arising from use. Verify against the official documentation — the user is solely responsible, use is at their own risk.
