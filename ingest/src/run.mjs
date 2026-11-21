#!/usr/bin/env node
/**
 * Ingest documentation sources into the docs7 index.
 *
 *   node ingest/src/run.mjs --list
 *   node ingest/src/run.mjs --only typescript,react,next.js
 *   node ingest/src/run.mjs --all [--concurrency 4] [--max-files 300]
 *
 * Env: DOCS7_API, DOCS7_ADMIN_TOKEN
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVersion } from "./versions.mjs";
import { sparseCheckout, cleanup, listFiles } from "./source.mjs";
import { parseDocument } from "./parse.mjs";
import { makePusher } from "./push.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, "..", "..");

const API = (process.env.DOCS7_API ?? "https://docs7-api.dotsyazilim1.workers.dev").replace(/\/+$/, "");
const ADMIN_TOKEN = process.env.DOCS7_ADMIN_TOKEN ?? "";
const SEA = process.argv.includes("--sea");
const WORKER_API = SEA ? process.env.DOCS7_SEA_API : API;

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
} else if (!all) {
  console.error("Pass --all or --only <csv> (see --list)");
  process.exit(2);
}
if (limitLibs > 0) picked = picked.slice(0, limitLibs);
if (!dry && !ADMIN_TOKEN) {
  console.error("DOCS7_ADMIN_TOKEN is required");
  process.exit(2);
}

const pusher = makePusher({ api: WORKER_API, adminToken: ADMIN_TOKEN });

async function ingestOne(src) {
  const t0 = Date.now();
  const ver = await resolveVersion(src.versionSource);
  const version = ver.version ?? "latest";
  let dir;
  try {
    const co = await sparseCheckout({ repo: src.repo, docsPath: src.docsPath ?? "" });
    dir = co.dir;
    const files = await listFiles({
      root: dir,
      docsPath: src.docsPath ?? "",
      include: src.include ?? ["**/*.md"],
      exclude: src.exclude ?? [],
      maxFiles,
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
        defaultLang: src.defaultLang,
      });
      chunks.push(...parsed);
    }

    const bytes = chunks.reduce((n, c) => n + c.content.length, 0);
    if (!dry) {
      await pusher.pushLibrary({
        library: {
          id: src.id,
          name: src.name,
          description: src.description,
          homepage: src.homepage,
          repo: src.repo,
          license: src.license,
          source_url: src.homepage,
          aliases: src.aliases,
          popularity: src.popularity,
        },
        version,
        major: Number(String(version).split(".")[0]) || null,
        sourceCommit: co.commit,
        chunks,
      });
    } else {
      console.log(`    (dry) ${files.length} files -> ${chunks.length} chunks`);
    }
    return { ok: true, name: src.name, id: src.id, version, files: files.length, chunks: chunks.length, bytes, ms: Date.now() - t0 };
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
      ingestOne(src).then((r) => {
        active--;
        done++;
        results.push(r);
        const tag = r.ok ? "ok  " : "FAIL";
        const detail = r.ok
          ? `${r.files} files, ${r.chunks} chunks, ${(r.bytes / 1024).toFixed(0)} KB, ${(r.ms / 1000).toFixed(1)}s`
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
