#!/usr/bin/env node
/**
 * Ingest documentation sources into the editio index.
 *
 *   node ingest/src/run.mjs --list
 *   node ingest/src/run.mjs --only typescript,react,next.js
 *   node ingest/src/run.mjs --all [--concurrency 4] [--max-files 300]
 *   node ingest/src/run.mjs --append --only tailwind,shadcn   # new libraries, no D1 reads
 *   node ingest/src/run.mjs --only next.js --version 15.5.0    # backfill an exact older release (multi-version)
 *
 * Env: EDITIO_CF_API_TOKEN, EDITIO_CF_ACCOUNT_ID (writes straight to D1, see d1.mjs)
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVersion } from "./versions.mjs";
import { sparseCheckout, cleanup, listFiles, resolveDocsRef } from "./source.mjs";
import { parseDocument, doccPageToMarkdown } from "./parse.mjs";
import { collectDoccPages } from "./docc.mjs";
import { collectCrawlPages } from "./crawl.mjs";
import { makePusher } from "./push.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, "..", "..");


function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}

const only = arg("only", null);
const all = process.argv.includes("--all");
const dry = process.argv.includes("--dry");
const maxFiles = Number(arg("max-files", 300));
const concurrency = Number(arg("concurrency", 3));
const limitLibs = Number(arg("limit", 0));
const append = process.argv.includes("--append");
// --version <ver>: ingest that exact release instead of registry latest
// (multi-version backfill; only honest when the docs repo carries the tag —
// HEAD/branch content is still labelled snapshot-<commit>, never the
// requested version).
const explicitVersionRaw = arg("version", null);
const explicitVersion =
  typeof explicitVersionRaw === "string" && explicitVersionRaw.trim() ? explicitVersionRaw.trim().replace(/^v/, "") : null;

const sources = JSON.parse(readFileSync(join(root, "docs-sources.json"), "utf8"));

if (process.argv.includes("--list")) {
  for (const s of sources) console.log(`${s.enabled ? "ON " : "off"} ${s.name.padEnd(24)} ${s.id}${s.docsPath ? "  " + s.docsPath : ""}`);
  process.exit(0);
}

let picked = sources.filter((s) => s.enabled);
if (only) {
  const needles = String(only).toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  picked = picked.filter((s) =>
    needles.some((n) => s.id.toLowerCase().includes(n) || s.name.toLowerCase().includes(n)),
  );
  // Respect caller order (check-stale emits oldest-indexed first): the
  // --limit slice below then ingests the longest-behind libraries first and
  // leaves the rest for the next run. Stable for ties (broad needles).
  const rank = (s) =>
    Math.min(...needles.map((n, i) => (s.id.toLowerCase().includes(n) || s.name.toLowerCase().includes(n) ? i : Infinity)));
  picked.sort((a, b) => rank(a) - rank(b));
} else if (!all) {
  console.error("Pass --all or --only <csv> (see --list)");
  process.exit(2);
}
if (limitLibs > 0) picked = picked.slice(0, limitLibs);
const CF_TOKEN = process.env.EDITIO_CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
const CF_ACCOUNT = process.env.EDITIO_CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
if (!dry && (!CF_TOKEN || !CF_ACCOUNT)) {
  console.error("EDITIO_CF_API_TOKEN and EDITIO_CF_ACCOUNT_ID are required");
  process.exit(2);
}

// Stale-plan from check-stale.mjs (same CI job/run): skips duplicate
// registry + ref resolution per library. Ignored when older than 1h, so a
// leftover file from a manual run days ago can never steer ref selection.
let stalePlan = {};
try {
  const _plan = JSON.parse(readFileSync(process.env.EDITIO_STALE_PLAN || join(root, ".editio-stale-plan.json"), "utf8"));
  if (Date.now() - Date.parse(_plan.generated_at ?? "") < 3600e3) stalePlan = _plan.libs ?? {};
} catch {}

const pusher = makePusher({ append });

// Per-library accumulated-chunk cap, enforced during parsing (before the
// D1 budget check in push): a heading-dense upstream source must fail this
// library cleanly instead of OOMing the shared ingest process. Generous:
// the whole index is ~76k chunks across ~170 libraries.
const MAX_CHUNKS_PER_LIBRARY = 100_000;
function assertChunkCap(chunks, label) {
  if (chunks.length > MAX_CHUNKS_PER_LIBRARY) {
    throw new Error(`${label}: ${chunks.length} chunks exceeds per-library cap ${MAX_CHUNKS_PER_LIBRARY} — refusing to publish`);
  }
}

async function ingestDocc(src) {
  if (explicitVersion) throw new Error(`--version is not supported for DocC source ${src.id} (no versioned ref)`);
  const t0 = Date.now();
  // DocC has no versioned repo ref to check out; label honestly as a dated snapshot.
  const version = `snapshot-${new Date().toISOString().slice(0, 10)}`;
  const limit = Math.min(maxFiles, src.maxFiles ?? maxFiles);
  const pages = await collectDoccPages({ ...src.docc, maxFiles: limit });
  const chunks = [];
  for (const p of pages) {
    const text = doccPageToMarkdown(p.json);
    if (text.trim().length < 40) continue;
    const pagePath = p.url.replace(src.docc.root, "").replace(/^\/+/, "");
    const parsed = parseDocument({
      text,
      relPath: `${pagePath || "index"}.md`,
      docsPath: "",
      repo: src.repo,
      libraryId: src.id,
      version,
      urlTemplate: src.urlTemplate,
    });
    chunks.push(...parsed);
    assertChunkCap(chunks, `DocC ${src.id}`);
  }
  const bytes = chunks.reduce((n, c) => n + c.content.length, 0);
  // Validate BEFORE pushing: pushLibrary deletes the prior complete index
  // in its first batch, so a zero-chunk check after the push would publish
  // an empty ready version (the git path already guards before pushing).
  if (!chunks.length) {
    throw new Error(`zero chunks from DocC ${src.id} (${pages.length} pages) — refusing to publish empty index`);
  }
  if (!dry) {
    await pusher.pushLibrary({
      library: {
        id: src.id,
        name: src.name,
        description: src.description,
        homepage: src.homepage,
        license: src.license,
        aliases: src.aliases,
        popularity: src.popularity,
      },
      version,
      major: Number(String(version).split(".")[0]) || null,
      sourceCommit: `docc-${new Date().toISOString().slice(0, 10)}`,
      chunks,
    });
  } else {
    console.log(`    (dry) ${pages.length} docc pages -> ${chunks.length} chunks`);
  }
  return { ok: true, name: src.name, id: src.id, version, files: pages.length, chunks: chunks.length, bytes, ms: Date.now() - t0 };
}

async function ingestCrawl(src) {
  const t0 = Date.now();
  // docs.rs crawls pin the crates.io version (exact label); pkg.go.dev/std
  // has no per-release URL, so it is labelled snapshot-<date> like DocC.
  // --version on a pkggo crawl would be a fake label: refuse it.
  if (src.crawl.type === "pkggo-std" && explicitVersion) {
    throw new Error(`--version is not supported for pkggo-std crawl ${src.id} (pkg.go.dev/std is not version-pinned)`);
  }
  const ver = stalePlan[src.id] ? { version: stalePlan[src.id].version } : await resolveVersion(src.versionSource);
  const pinned = explicitVersion ?? (ver.version && ver.version !== "latest" ? ver.version : null);
  const { label: version, pages } = await collectCrawlPages(src.crawl, { version: pinned });
  const limit = Math.min(maxFiles, src.maxFiles ?? maxFiles);
  const chunks = [];
  for (const p of pages.slice(0, Math.max(limit, src.crawl.maxPages ?? limit))) {
    if (p.text.trim().length < 40) continue;
    const parsed = parseDocument({
      text: p.text,
      relPath: p.relPath,
      docsPath: "",
      repo: src.repo ?? "",
      libraryId: src.id,
      version,
      urlTemplate: p.url,
    });
    chunks.push(...parsed);
    assertChunkCap(chunks, `crawl ${src.id}`);
  }
  const bytes = chunks.reduce((n, c) => n + c.content.length, 0);
  if (!chunks.length) {
    throw new Error(`zero chunks from crawl ${src.id} (${pages.length} pages) — refusing to publish empty index`);
  }
  if (!dry) {
    await pusher.pushLibrary({
      library: {
        id: src.id,
        name: src.name,
        description: src.description,
        homepage: src.homepage,
        license: src.license,
        aliases: src.aliases,
        popularity: src.popularity,
      },
      version,
      major: Number(String(version).split(".")[0]) || null,
      sourceCommit: `crawl-${new Date().toISOString().slice(0, 10)}`,
      chunks,
    });
  } else {
    console.log(`    (dry) ${pages.length} crawl pages -> ${chunks.length} chunks`);
  }
  return { ok: true, name: src.name, id: src.id, version, files: pages.length, chunks: chunks.length, bytes, ms: Date.now() - t0 };
}

async function ingestOne(src) {
  if (src.docc) {
    try {
      return await ingestDocc(src);
    } catch (e) {
      return { ok: false, name: src.name, id: src.id, error: String(e?.message ?? e), ms: 0 };
    }
  }
  if (src.crawl) {
    try {
      return await ingestCrawl(src);
    } catch (e) {
      return { ok: false, name: src.name, id: src.id, error: String(e?.message ?? e), ms: 0 };
    }
  }
  const t0 = Date.now();
  const ver = explicitVersion
    ? { version: explicitVersion, ref: null }
    : stalePlan[src.id]
      ? { version: stalePlan[src.id].version, ref: stalePlan[src.id].ref ?? null }
      : await resolveVersion(src.versionSource);
  const registryVersion = ver.version ?? "latest";
  // Only trust a github-tags ref when the tag lives in the docs repo itself.
  const sameRepoRef =
    ver.ref && src.versionSource?.package?.toLowerCase() === src.repo?.toLowerCase() ? ver.ref : null;
  const cachedPlan = !explicitVersion && stalePlan[src.id]?.plan ? stalePlan[src.id].plan : null;
  const plan = cachedPlan ?? await resolveDocsRef({
    repo: src.repo,
    docsRef: src.docsRef,
    version: registryVersion,
    versionRef: sameRepoRef,
  }).catch(() => ({ ref: "HEAD", kind: "head", commit: null }));
  let dir;
  try {
    const co = await sparseCheckout({ repo: src.repo, docsPath: src.docsPath ?? "", branch: plan.ref });
    dir = co.dir;
    const tClone = Date.now() - t0;
    // Exact release label only when the cloned ref is the version tag itself.
    // Otherwise this is a docs-HEAD snapshot — say so, never fake the version.
    const version = plan.kind === "tag" ? registryVersion : `snapshot-${co.commit.slice(0, 8)}`;
    const files = await listFiles({
      root: dir,
      docsPath: src.docsPath ?? "",
      include: src.include ?? ["**/*.md"],
      exclude: src.exclude ?? [],
      maxFiles: Math.min(maxFiles, src.maxFiles ?? maxFiles),
    });

    const chunks = [];
    for (const f of files) {
      let text;
      try {
        text = readFileSync(f.full, "utf8");
      } catch {
        continue;
      }
      const repoPath = src.docsPath ? `${src.docsPath.replace(/\/+$/, "")}/${f.rel}` : f.rel;
      const parsed = parseDocument({
        text,
        relPath: repoPath,
        docsPath: src.docsPath ?? "",
        repo: src.repo,
        libraryId: src.id,
        version,
        urlTemplate: src.urlTemplate,
      });
      chunks.push(...parsed);
      assertChunkCap(chunks, src.repo);
    }

    const tParse = Date.now() - t0 - tClone;
    const bytes = chunks.reduce((n, c) => n + c.content.length, 0);
    // A resolved ref that yields nothing is a wrong tag/path combination,
    // not an empty library. Failing here keeps the previous index intact
    // instead of replacing it with a ready-but-empty version row.
    if (!chunks.length) {
      throw new Error(`zero chunks from ${src.repo}@${plan.ref} (${files.length} files) — refusing to publish empty index`);
    }
    let tPush = 0;
    if (!dry) {
      const _tp = Date.now();
      await pusher.pushLibrary({
        library: {
          id: src.id,
          name: src.name,
          description: src.description,
          homepage: src.homepage,
          license: src.license,
          aliases: src.aliases,
          popularity: src.popularity,
        },
        version,
        major: Number(String(version).split(".")[0]) || null,
        sourceCommit: co.commit,
        chunks,
      });
      tPush = Date.now() - _tp;
    } else {
      console.log(`    (dry) ${files.length} files -> ${chunks.length} chunks`);
    }
    return { ok: true, name: src.name, id: src.id, version, files: files.length, chunks: chunks.length, bytes, ms: Date.now() - t0, phases: { clone: tClone, parse: tParse, push: tPush } };
  } catch (e) {
    return { ok: false, name: src.name, id: src.id, error: String(e?.message ?? e), ms: Date.now() - t0 };
  } finally {
    if (dir) await cleanup(dir);
  }
}

const queue = [...picked];
const results = [];
let active = 0;
let done = 0;

await new Promise((resolve) => {
  function next() {
    if (!queue.length && active === 0) return resolve();
    while (active < concurrency && queue.length) {
      const src = queue.shift();
      active++;
      ingestOne(src)
        .catch((e) => ({ ok: false, name: src.name, id: src.id, error: String(e?.message ?? e), ms: 0 }))
        .then((r) => {
        active--;
        done++;
        results.push(r);
        const tag = r.ok ? "ok  " : "FAIL";
        const detail = r.ok
          ? `${r.files} files, ${r.chunks} chunks, ${(r.bytes / 1024).toFixed(0)} KB, ${(r.ms / 1000).toFixed(1)}s` +
            (r.phases ? ` [clone ${(r.phases.clone / 1000).toFixed(1)}s parse ${(r.phases.parse / 1000).toFixed(1)}s push ${(r.phases.push / 1000).toFixed(1)}s]` : "")
          : r.error;
        console.log(`[${String(done).padStart(2)}/${picked.length}] ${tag} ${r.name.padEnd(22)} ${String(r.version ?? "").padEnd(10)} ${detail}`);
        next();
      });
    }
  }
  next();
});

const ok = results.filter((r) => r.ok);
const bad = results.filter((r) => !r.ok);
console.log(`\ndone: ${ok.length} ok, ${bad.length} failed`);
console.log(`chunks: ${ok.reduce((n, r) => n + r.chunks, 0)}  bytes: ${(ok.reduce((n, r) => n + r.bytes, 0) / 1e6).toFixed(1)} MB`);
if (bad.length) {
  for (const b of bad) console.log(`  FAIL ${b.name}: ${b.error}`);
  process.exitCode = 1;
}
