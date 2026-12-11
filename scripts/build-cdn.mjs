#!/usr/bin/env node
/**
 * build-cdn.mjs — export the D1 index as static files for editiocdn.dots.net.tr.
 *
 * Outputs (default ./cdn-dist, gitignored):
 *   catalog.json          libraries + aliases + versions + pack pointers
 *   stats.json            index size (replaces the /v1/stats full scan)
 *   packs/<10hex>.gz   per-library pack: `sections` = latest version
 *                      (legacy clients), `versions[]` = every retained
 *                      version with its own sections (multi-version)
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
 * Catalog signing: EDITIO_CATALOG_SIGNING_KEY (PEM, CI secret) or
 * EDITIO_CATALOG_SIGNING_KEY_FILE or ~/.editio/catalog-signing-key.pem;
 * without a key the build refuses to publish an unsigned catalog.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash, createSign } from "node:crypto";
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
  // The wrangler subprocess never needs the catalog signing key.
  delete env.EDITIO_CATALOG_SIGNING_KEY;
  delete env.EDITIO_CATALOG_SIGNING_KEY_FILE;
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

const MAX_FETCH_BYTES = 64 * 1024 * 1024;

async function fetchBytes(url, cap = MAX_FETCH_BYTES) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) return null;
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > cap) throw new Error(`${url} -> body exceeds ${cap} bytes`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      throw new Error(`${url} -> body exceeds ${cap} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Catalog signing key (RSA private PEM). Resolution order, first hit wins:
//   EDITIO_CATALOG_SIGNING_KEY        PEM content (CI secret; literal \n ok)
//   EDITIO_CATALOG_SIGNING_KEY_FILE   path to a PEM file
//   ~/.editio/catalog-signing-key.pem (local operator default)
// The key is a trust root SEPARATE from the R2 publish credentials: clients
// embed only the public half (editio_search.py CATALOG_PUBKEY_*), so a
// stolen R2 token alone cannot forge a catalog. No key -> refuse to publish.
function loadCatalogSigningKey() {
  const fromEnv = process.env.EDITIO_CATALOG_SIGNING_KEY;
  if (fromEnv) return fromEnv.replace(/\\n/g, "\n");
  const file = process.env.EDITIO_CATALOG_SIGNING_KEY_FILE || join(homedir(), ".editio", "catalog-signing-key.pem");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function signCatalog(catalogBytes, signingKeyPem) {
  const signer = createSign("RSA-SHA256");
  signer.update(catalogBytes);
  return signer.sign(signingKeyPem).toString("base64");
}

// Atomic catalog: the signature rides INSIDE catalog.json as the last key
// `_sig`, computed over the placeholder bytes (`"_sig":""`). One cacheable
// object can never skew against its signature the way the catalog.json +
// catalog.json.sig pair did at the edge (old catalog + new sig => every NEW
// client hard-failed until the stale edge entry expired; purge needs Zone
// Cache Purge permission the publish token lacks). Clients verify by exact
// string surgery: replace `"_sig":"<b64>"` with `"_sig":""` and RSA-verify.
// b64 has no quotes/backslash, and the placeholder occurs exactly once
// (asserted) — no JSON re-serialization equivalence assumptions.
// The legacy .sig file (over the final bytes) is still written for old
// clients that pair-verify; drop it once those are gone.
export function atomicCatalog(catalogObj, signingKeyPem) {
  const placeholder = Buffer.from(JSON.stringify({ ...catalogObj, _sig: "" }), "utf8");
  const needle = Buffer.from('"_sig":""', "utf8");
  if (placeholder.indexOf(needle) === -1 || placeholder.indexOf(needle, placeholder.indexOf(needle) + needle.length) !== -1) {
    throw new Error("atomic catalog: `_sig` placeholder not unique — refusing to publish");
  }
  const innerSig = signCatalog(placeholder, signingKeyPem);
  const bytes = Buffer.concat([
    placeholder.subarray(0, placeholder.indexOf(needle)),
    Buffer.from(`"_sig":"${innerSig}"`, "utf8"),
    placeholder.subarray(placeholder.indexOf(needle) + needle.length),
  ]);
  return { bytes, legacySig: signCatalog(bytes, signingKeyPem) };
}

// A seeded/pre-existing pack is trusted only if its embedded version
// entries match current D1 (indexed_at/source_commit + actual chunk
// counts per version). Catches D1 corrections/deletions made under the
// same version after the pack was published.
function packMatchesD1(buf, lib, countMap) {
  let pack;
  try {
    pack = JSON.parse(gunzipSync(buf).toString("utf8"));
  } catch {
    return false;
  }
  if (pack?.library_id !== lib.id) return false;
  const entries =
    Array.isArray(pack.versions) && pack.versions.length
      ? pack.versions
      : [{ version: pack.version, indexed_at: pack.indexed_at, source_commit: pack.source_commit, sections: pack.sections }];
  if (entries.length !== lib.versions.length) return false;
  for (const v of lib.versions) {
    const e = entries.find((x) => x.version === v.version);
    if (!e) return false;
    if ((e.sections?.length ?? -1) !== (countMap.get(`${lib.id}\n${v.version}`) ?? -1)) return false;
    if ((e.indexed_at ?? null) !== (v.indexed_at ?? null)) return false;
    if ((e.source_commit ?? null) !== (v.source_commit ?? null)) return false;
  }
  return true;
}

async function main() {
  const signingKey = loadCatalogSigningKey();
  if (!signingKey) {
    throw new Error(
      "catalog signing key not found (set EDITIO_CATALOG_SIGNING_KEY, EDITIO_CATALOG_SIGNING_KEY_FILE, or ~/.editio/catalog-signing-key.pem) — refusing to publish an unsigned catalog",
    );
  }
  mkdirSync(join(OUT, "packs"), { recursive: true });
  const [libraries, aliases, versions, bytesRows] = await Promise.all([
    d1(`SELECT id, name, description, homepage, license, popularity FROM libraries ORDER BY popularity DESC, name`),
    d1(`SELECT alias, library_id FROM aliases ORDER BY alias`),
    d1(`SELECT library_id, version, major, source_commit, chunk_count, indexed_at FROM versions WHERE status='ready'`),
    d1(`SELECT COALESCE(SUM(LENGTH(content)),0) AS b FROM chunks`),
  ]);

  // Fail closed: never publish an empty pack over a good one. A ready
  // version with zero chunks means a disrupted ingest published empty;
  // aborting leaves the previously live catalog/pack serving.
  const emptyReady = versions.filter((v) => !(v.chunk_count > 0));
  if (emptyReady.length) {
    throw new Error(
      `refusing to publish: ready version(s) with zero chunks: ${emptyReady.map((v) => `${v.library_id}@${v.version}`).join(", ")}`,
    );
  }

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
  // Cache: reuse the live catalog's upstream values younger than
  // EDITIO_UPSTREAM_CACHE_HOURS (default 24; 0 disables) — a daily publish
  // otherwise re-resolves every non-static registry (~40s measured 2026-12-11).
  // Cached entries keep their original checked_at so the TTL stays honest.
  const upstreamMap = new Map(); // id -> { version, at }
  const upstreamTtlMs = Math.max(0, Number(process.env.EDITIO_UPSTREAM_CACHE_HOURS ?? 24)) * 3600e3;
  let cachedCount = 0;
  if (upstreamTtlMs > 0) {
    try {
      const live = await fetch(`${CDN_BASE}/catalog.json`).then((r) => (r.ok ? r.json() : null));
      for (const l of live?.libraries ?? []) {
        const at = Date.parse(l.upstream_checked_at ?? "");
        if (l.upstream_version && Number.isFinite(at) && Date.now() - at < upstreamTtlMs) {
          upstreamMap.set(l.id, { version: l.upstream_version, at: l.upstream_checked_at });
          cachedCount++;
        }
      }
    } catch {
      // Live catalog unreachable: resolve everything below.
    }
  }
  const withSource = sources.filter((s) => s.versionSource && s.versionSource.type !== "static" && !upstreamMap.has(s.id));
  const resolveT0 = Date.now();
  for (let i = 0; i < withSource.length; i += 8) {
    await Promise.all(
      withSource.slice(i, i + 8).map(async (s) => {
        const { version } = await resolveVersion(s.versionSource);
        if (version && version !== "latest") upstreamMap.set(s.id, { version, at: new Date().toISOString() });
      }),
    );
  }
  console.log(`upstream resolve: ${withSource.length} fetched, ${cachedCount} cached, ${Date.now() - resolveT0}ms`);

  const catalogLibs = libraries.map((l) => {
    const vers = verMap.get(l.id) ?? [];
    const latest = vers[0] ?? null;
    return {
      ...l,
      latest_version: latest?.version ?? null,
      versions: vers,
      aliases: aliasMap.get(l.id) ?? [],
      ...(pkgMap.get(l.id) ?? {}),
      ...(upstreamMap.has(l.id) ? { upstream_version: upstreamMap.get(l.id).version, upstream_checked_at: upstreamMap.get(l.id).at } : {}),
      // One pack per library (WAF allowlist is per-file, ~170 files max):
      // the filename hash covers the whole retained version set, so adding
      // or dropping a version yields a new immutable pack name.
      pack: latest ? `packs/${slugFor(l.id, vers.map((v) => v.version).join(","))}` : null,
    };
  });

  const targets = catalogLibs.filter((l) => l.pack);

  // Actual chunk counts per version (one grouped scan, fetched lazily):
  // the reference packMatchesD1 compares seeded/pre-existing packs against.
  let countMapCache = null;
  async function countMap() {
    if (!countMapCache) {
      const rows = await d1(`SELECT library_id, version, COUNT(*) AS n FROM chunks GROUP BY library_id, version`);
      countMapCache = new Map(rows.map((r) => [`${r.library_id}\n${r.version}`, Number(r.n)]));
    }
    return countMapCache;
  }

  if (SEED) {
    // Seed by id+version from the live catalog (not by guessing our own pack
    // name): survives pack-name scheme changes and never probes the CDN for
    // paths that do not exist (the WAF allowlist would 403 them anyway).
    const liveCatalog = await fetchBytes(`${CDN_BASE}/catalog.json`)
      .then((buf) => (buf ? JSON.parse(buf.toString("utf8")) : null))
      .catch(() => null);
    const livePack = new Map(
      (liveCatalog?.libraries ?? [])
        .filter((l) => l.pack)
        .map((l) => [
          `${l.id}\n${(l.versions ?? []).map((v) => v.version).join(",")}`,
          { pack: l.pack, sha256: l.pack_sha256 || null },
        ]),
    );
    const counts = await countMap();
    let seeded = 0;
    for (let i = 0; i < targets.length; i += 8) {
      await Promise.all(
        targets.slice(i, i + 8).map(async (lib) => {
          const file = join(OUT, lib.pack);
          if (FORCE) return;
          const remote = livePack.get(`${lib.id}\n${lib.versions.map((v) => v.version).join(",")}`);
          if (existsSync(file)) {
            // Pre-existing pack: keep only if it verifies against the live
            // catalog hash AND matches current D1; else drop and rebuild.
            const buf = readFileSync(file);
            if (remote?.sha256 && sha256Hex(buf) === remote.sha256 && packMatchesD1(buf, lib, counts)) return;
            rmSync(file, { force: true });
          }
          if (!remote) return; // new/changed pack: built from D1 below
          try {
            const buf = await fetchBytes(`${CDN_BASE}/${remote.pack}`);
            if (!buf) return; // new/changed pack: built from D1 below
            if (remote.sha256 && sha256Hex(buf) !== remote.sha256) return; // tampered seed: rebuild from D1
            if (!packMatchesD1(buf, lib, counts)) return; // stale vs D1: rebuild from D1
            writeFileSync(file, buf);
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
          // Resumable skip only for a pack that still matches current D1;
          // anything else (corrupt, tampered, stale) is rebuilt below.
          if (packMatchesD1(readFileSync(file), lib, await countMap())) {
            done++;
            return;
          }
          rmSync(file, { force: true });
        }
        const served = lib.versions[0];
        // Multi-version pack: one entry per retained version (newest first).
        // Top-level version/sections stay = latest for older clients.
        const versionEntries = [];
        let totalSections = 0;
        for (const v of lib.versions) {
          const rows = await d1(
            `SELECT key, title, heading_path, page, anchor, lang, kind, source_url, content FROM chunks WHERE library_id=${sqlLit(lib.id)} AND version=${sqlLit(v.version)} ORDER BY id`,
          );
          if (!rows.length) {
            throw new Error(`refusing to publish: ${lib.id}@${v.version} returned zero chunk rows`);
          }
          totalSections += rows.length;
          versionEntries.push({
            version: v.version,
            indexed_at: v.indexed_at,
            source_commit: v.source_commit,
            sections: rows,
          });
        }
        const pack = {
          library_id: lib.id,
          name: lib.name,
          homepage: lib.homepage,
          license: lib.license,
          version: served.version,
          indexed_at: served.indexed_at,
          source_commit: served.source_commit,
          sections: versionEntries[0]?.sections ?? [],
          versions: versionEntries,
        };
        const gz = gzipSync(Buffer.from(JSON.stringify(pack), "utf8"), { level: 6 });
        writeFileSync(file, gz);
        totalBytes += gz.length;
        done++;
        console.log(`[${done}/${targets.length}] ${lib.id}@${served.version} (+${lib.versions.length - 1} older) -> ${lib.pack} (${totalSections} sections, ${(gz.length / 1024).toFixed(0)} KB)`);
      }),
    );
  }

  // Integrity, two layers: (1) catalog carries each pack's sha256 — catches
  // pack-only tamper/corruption; (2) the catalog signature (embedded `_sig`,
  // atomicCatalog) is made with the signing key held outside the R2 publish
  // creds — catches catalog+pack tamper by an R2-token holder. Clients fail
  // closed on a missing/invalid signature or a hashless pack entry.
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
  const { bytes: catalogBytes, legacySig } = atomicCatalog(
    { generated_at: stats.generated_at, stats, libraries: catalogLibs },
    signingKey,
  );
  writeFileSync(join(OUT, "catalog.json"), catalogBytes);
  writeFileSync(join(OUT, "catalog.json.sig"), legacySig + "\n");
  console.log(JSON.stringify({ out: OUT, ...stats, pack_gz_bytes_written_this_run: totalBytes }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
