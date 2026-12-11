#!/usr/bin/env node
/**
 * build-cdn.mjs — export the D1 index as static files for editiocdn.dots.net.tr.
 *
 * Outputs (default ./cdn-dist, gitignored):
 *   catalog.json          libraries + aliases + versions + pack pointers
 *   stats.json            index size (replaces the /v1/stats full scan)
 *   packs/<slug>--<version>.json.gz   per-library sections (raw content)
 *
 * Auth: export the editio account's Cloudflare credentials, e.g.
 *   export CLOUDFLARE_API_TOKEN=$EDITIO_CF_API_TOKEN CLOUDFLARE_ACCOUNT_ID=$EDITIO_CF_ACCOUNT_ID
 *   node scripts/build-cdn.mjs [--out DIR] [--force] [--seed-from-cdn]
 * Existing pack files are skipped unless --force (resumable).
 * Upload afterwards with scripts/upload-cdn.sh.
 * --seed-from-cdn (used by the daily GitHub Actions refresh): download the
 * currently published packs into OUT first, so unchanged libraries are
 * skipped and only libraries whose version changed since the last publish
 * are re-exported from D1 (pack filenames embed the version).
 * EDITIO_CF_API_TOKEN / EDITIO_CF_ACCOUNT_ID are accepted as aliases for
 * CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID (same names as CI secrets).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { resolveVersion } from "../ingest/src/versions.mjs";

const execFileP = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const OUT = args.includes("--out") ? args[args.indexOf("--out") + 1] : join(ROOT, "cdn-dist");
const FORCE = args.includes("--force");
const SEED = args.includes("--seed-from-cdn");
const CDN_BASE = (process.env.EDITIO_CDN || "https://editiocdn.dots.net.tr").replace(/\/+$/, "");

function sqlLit(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

async function d1(sql) {
  // Pinned exact (sync worker/package-lock.json): this runs in CI with CF tokens in env.
  const [bin, prefix] = process.env.WRANGLER ? [process.env.WRANGLER, []] : ["npx", ["wrangler@4.173.0"]];
  const env = { ...process.env };
  if (!env.CLOUDFLARE_API_TOKEN && env.EDITIO_CF_API_TOKEN) env.CLOUDFLARE_API_TOKEN = env.EDITIO_CF_API_TOKEN;
  if (!env.CLOUDFLARE_ACCOUNT_ID && env.EDITIO_CF_ACCOUNT_ID) env.CLOUDFLARE_ACCOUNT_ID = env.EDITIO_CF_ACCOUNT_ID;
  const { stdout } = await execFileP(
    bin,
    [...prefix, "d1", "execute", "DB", "-c", join(ROOT, "worker/wrangler.toml"), "--remote", "--json", `--command=${sql}`],
    { cwd: ROOT, maxBuffer: 256 * 1024 * 1024, env },
  );
  const parsed = JSON.parse(stdout);
  return parsed[0]?.results ?? [];
}

function parseVersion(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+](.*))?$/.exec(String(v).trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2] ?? 0), patch: Number(m[3] ?? 0), pre: m[4] ?? "" };
}
function cmpVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa && !pb) return String(a).localeCompare(String(b));
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

// Short, deterministic pack name: the WAF allowlist (scripts/cdn-guard.mjs)
// lists every pack path in one Free-plan rule capped at 4096 chars, so names
// must stay short (~23 chars per entry -> ~170 packs). Same id+version -> same
// name, so --seed-from-cdn and immutable edge caching keep working.
// ponytail: 40-bit prefix, collision-free in practice for hundreds of packs;
// upgrade path: Pro plan (20 rules) or longer prefix split across rules.
export function slugFor(libraryId, version) {
  return `${createHash("sha256").update(`${libraryId}\n${version}`).digest("hex").slice(0, 10)}.gz`;
}

async function main() {
  mkdirSync(join(OUT, "packs"), { recursive: true });
  const [libraries, aliases, versions, bytesRows] = await Promise.all([
    d1(`SELECT id, name, description, homepage, license, popularity FROM libraries ORDER BY popularity DESC, name`),
    d1(`SELECT alias, library_id FROM aliases ORDER BY alias`),
    d1(`SELECT library_id, version, major, source_commit, chunk_count, indexed_at FROM versions WHERE status='ready'`),
    d1(`SELECT COALESCE(SUM(LENGTH(content)),0) AS b FROM chunks`),
  ]);

  const aliasMap = new Map();
  for (const a of aliases) {
    if (!aliasMap.has(a.library_id)) aliasMap.set(a.library_id, []);
    aliasMap.get(a.library_id).push(a.alias);
  }
  const verMap = new Map();
  for (const v of versions) {
    if (!verMap.has(v.library_id)) verMap.set(v.library_id, []);
    verMap.get(v.library_id).push(v);
  }
  for (const list of verMap.values()) list.sort((x, y) => cmpVersion(y.version, x.version));

  // Canonical registry package name for client manifest matching (e.g. npm
  // "@tanstack/react-query"). docs-sources.json is the ingest source of truth;
  // ponytail: merged here instead of a D1 column/migration.
  const pkgMap = new Map();
  let sources = [];
  try {
    sources = JSON.parse(readFileSync(join(ROOT, "docs-sources.json"), "utf8"));
    for (const s of sources) {
      if (s.versionSource?.package) {
        pkgMap.set(s.id, { package: s.versionSource.package, package_type: s.versionSource.type ?? null });
      }
    }
  } catch {
    // Catalog without package names; clients fall back to id/name/alias heuristics.
  }

  // Registry latest per library (npm/PyPI/crates/...), so clients can tell a
  // user's installed version is behind upstream even when the docs are a
  // snapshot. resolveVersion never throws; "latest" = unknown, omitted.
  const upstreamMap = new Map();
  const withSource = sources.filter((s) => s.versionSource && s.versionSource.type !== "static");
  for (let i = 0; i < withSource.length; i += 8) {
    await Promise.all(
      withSource.slice(i, i + 8).map(async (s) => {
        const { version } = await resolveVersion(s.versionSource);
        if (version && version !== "latest") upstreamMap.set(s.id, version);
      }),
    );
  }
  const upstreamCheckedAt = new Date().toISOString();

  const catalogLibs = libraries.map((l) => {
    const vers = verMap.get(l.id) ?? [];
    const latest = vers[0] ?? null;
    return {
      ...l,
      latest_version: latest?.version ?? null,
      versions: vers,
      aliases: aliasMap.get(l.id) ?? [],
      ...(pkgMap.get(l.id) ?? {}),
      ...(upstreamMap.has(l.id) ? { upstream_version: upstreamMap.get(l.id), upstream_checked_at: upstreamCheckedAt } : {}),
      pack: latest ? `packs/${slugFor(l.id, latest.version)}` : null,
    };
  });

  const targets = catalogLibs.filter((l) => l.pack);

  if (SEED) {
    // Seed by id+version from the live catalog (not by guessing our own pack
    // name): survives pack-name scheme changes and never probes the CDN for
    // paths that do not exist (the WAF allowlist would 403 them anyway).
    const liveCatalog = await fetch(`${CDN_BASE}/catalog.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const livePack = new Map(
      (liveCatalog?.libraries ?? []).filter((l) => l.pack).map((l) => [`${l.id}\n${l.latest_version}`, l.pack]),
    );
    let seeded = 0;
    for (let i = 0; i < targets.length; i += 8) {
      await Promise.all(
        targets.slice(i, i + 8).map(async (lib) => {
          const file = join(OUT, lib.pack);
          if (existsSync(file)) return;
          const remote = livePack.get(`${lib.id}\n${lib.latest_version}`);
          if (!remote) return; // new/changed pack: built from D1 below
          try {
            const res = await fetch(`${CDN_BASE}/${remote}`);
            if (!res.ok) return; // new/changed pack: built from D1 below
            writeFileSync(file, Buffer.from(await res.arrayBuffer()));
            seeded++;
          } catch {
            // offline or pack unpublished: built from D1 below
          }
        }),
      );
    }
    console.log(`seeded ${seeded} unchanged packs from ${CDN_BASE}`);
  }

  let done = 0;
  let totalBytes = 0;
  for (let i = 0; i < targets.length; i += 4) {
    const batch = targets.slice(i, i + 4);
    await Promise.all(
      batch.map(async (lib) => {
        const file = join(OUT, lib.pack);
        if (existsSync(file) && !FORCE) {
          done++;
          return;
        }
        const served = lib.versions[0];
        const rows = await d1(
          `SELECT key, title, heading_path, page, anchor, lang, kind, source_url, content FROM chunks WHERE library_id=${sqlLit(lib.id)} AND version=${sqlLit(served.version)} ORDER BY id`,
        );
        const pack = {
          library_id: lib.id,
          name: lib.name,
          homepage: lib.homepage,
          license: lib.license,
          version: served.version,
          indexed_at: served.indexed_at,
          source_commit: served.source_commit,
          sections: rows,
        };
        const gz = gzipSync(Buffer.from(JSON.stringify(pack), "utf8"), { level: 6 });
        writeFileSync(file, gz);
        totalBytes += gz.length;
        done++;
        console.log(`[${done}/${targets.length}] ${lib.id}@${served.version} -> ${lib.pack} (${rows.length} sections, ${(gz.length / 1024).toFixed(0)} KB)`);
      }),
    );
  }

  // Integrity: catalog carries each pack's sha256; editio_search.py verifies
  // before use. ponytail: catalog itself is unsigned (same R2 write creds
  // publish both) — this catches pack-only tamper/corruption, not a full
  // bucket takeover. Upgrade path: sign catalog.json releases.
  for (const lib of targets) {
    lib.pack_sha256 = createHash("sha256").update(readFileSync(join(OUT, lib.pack))).digest("hex");
  }

  const stats = {
    ok: true,
    generated_at: new Date().toISOString(),
    libraries: libraries.length,
    versions: versions.length,
    chunks: versions.reduce((n, v) => n + (v.chunk_count ?? 0), 0),
    content_bytes: Number(bytesRows[0]?.b ?? 0),
    latest_indexed_at: versions.map((v) => v.indexed_at).filter(Boolean).sort().at(-1) ?? null,
    oldest_indexed_at: versions.map((v) => v.indexed_at).filter(Boolean).sort()[0] ?? null,
    packs: targets.length,
  };
  writeFileSync(join(OUT, "stats.json"), JSON.stringify(stats));
  writeFileSync(join(OUT, "catalog.json"), JSON.stringify({ generated_at: stats.generated_at, stats, libraries: catalogLibs }));
  console.log(JSON.stringify({ out: OUT, ...stats, pack_gz_bytes_written_this_run: totalBytes }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
