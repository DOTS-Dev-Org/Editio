#!/usr/bin/env node
/**
 * Which catalog libraries are behind upstream?
 *
 *   node ingest/src/check-stale.mjs [--only next.js,react]
 *
 * Prints one `STALE <id> <reason>` line per stale library, then a final
 * `STALE_CSV=<ids>` line. With GITHUB_OUTPUT set, also writes
 * `stale=<ids>` / `count=<n>` step outputs (used by .github/workflows/ingest.yml).
 *
 * Freshness rule, mirroring run.mjs labelling:
 *   - version tag exists in docs repo -> fresh iff indexed version === registry latest
 *   - otherwise (docs HEAD / branch)   -> fresh iff indexed source_commit === upstream
 *     HEAD sha, or the snapshot is younger than 7 days (HEAD moves on almost every
 *     upstream commit; re-ingesting a <7d snapshot daily is pure churn)
 *   - DocC (no repo ref)               -> fresh iff indexed within 7 days
 *   - never indexed                    -> stale
 * A library that cannot be checked is reported stale: re-ingesting is the
 * safe failure mode, a skipped check silently freezes the index.
 */
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVersion } from "./versions.mjs";
import { resolveDocsRef } from "./source.mjs";
import { d1All } from "./d1.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, "..", "..");
const CONCURRENCY = 6;
const MAX_AGE_DAYS = 7; // DocC snapshots and non-tag (branch/HEAD) snapshots

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? null : process.argv[i + 1];
}

let sources = JSON.parse(readFileSync(join(root, "docs-sources.json"), "utf8")).filter((s) => s.enabled);
const only = arg("only");
if (only) {
  const needles = only.toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  sources = sources.filter((s) =>
    needles.some((n) => s.id.toLowerCase().includes(n) || s.name.toLowerCase().includes(n)),
  );
}

// One D1 query for every library (not one request per library). A D1 failure
// throws and fails the run loudly instead of marking everything stale.
// Multi-version retention keeps older majors around, so "current" is the
// highest semver (not the most recently backfilled row); snapshot-only
// libraries fall back to the newest indexed_at. Keep the tiny parse/cmp in
// sync with push.mjs selectRetainedVersions.
function semverKey(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}
const rowsById = new Map();
for (const r of await d1All(
  `SELECT library_id, version, major, status, chunk_count, indexed_at, source_commit
     FROM versions WHERE status='ready' ORDER BY indexed_at DESC`,
)) {
  if (!rowsById.has(r.library_id)) rowsById.set(r.library_id, []);
  rowsById.get(r.library_id).push(r);
}
for (const rows of rowsById.values()) {
  const semver = rows.filter((r) => semverKey(r.version));
  const current = semver.length
    ? semver.sort((a, b) => {
        const ka = semverKey(a.version);
        const kb = semverKey(b.version);
        return kb[0] - ka[0] || kb[1] - ka[1] || kb[2] - ka[2];
      })[0]
    : rows[0]; // ORDER BY indexed_at DESC above
  rows.current = current;
  rows.snapshot = rows.find((r) => !semverKey(r.version)) ?? null; // newest first
}

async function indexedRow(src) {
  return rowsById.get(src.id)?.current ?? null;
}

const indexedAtById = new Map();

async function staleReason(src) {
  let row = await indexedRow(src);
  indexedAtById.set(src.id, row?.indexed_at ?? null);
  if (!row) return { reason: "not indexed", entry: null };
  // A ready version with zero chunks is a poisoned publish (bad ref/tag):
  // always re-ingest regardless of version/HEAD comparisons below.
  if (!row.chunk_count) return { reason: `indexed version ${row.version} has 0 chunks`, entry: null };

  if (src.docc) {
    const ageDays = (Date.now() - new Date(row.indexed_at).getTime()) / 86_400_000;
    return { reason: ageDays > MAX_AGE_DAYS ? `docc snapshot ${Math.floor(ageDays)}d old` : null, entry: null };
  }

  if (src.crawl) {
    if (src.crawl.type === "pkggo-std") {
      // pkg.go.dev/std has no version pin: refresh the snapshot weekly.
      const ageDays = (Date.now() - new Date(row.indexed_at).getTime()) / 86_400_000;
      return { reason: ageDays > MAX_AGE_DAYS ? `pkg.go.dev/std snapshot ${Math.floor(ageDays)}d old` : null, entry: null };
    }
    if (src.crawl.type === "docsrs") {
      const ver = await resolveVersion(src.versionSource);
      const latest = ver.version ?? "latest";
      return { reason: row.version === latest ? null : `${row.version} -> ${latest}`, entry: { version: latest } };
    }
  }

  const ver = await resolveVersion(src.versionSource);
  const registryVersion = ver.version ?? "latest";
  const sameRepoRef =
    ver.ref && src.versionSource?.package?.toLowerCase() === src.repo?.toLowerCase() ? ver.ref : null;
  const plan = await resolveDocsRef({
    repo: src.repo,
    docsRef: src.docsRef,
    version: registryVersion,
    versionRef: sameRepoRef,
  });

  const entry = { version: registryVersion, ref: ver.ref ?? null, plan: { ref: plan.ref, kind: plan.kind, commit: plan.commit ?? null } };
  if (plan.kind === "tag") {
    return { reason: row.version === registryVersion ? null : `${row.version} -> ${registryVersion}`, entry };
  }
  // Without a tag, ingest writes a snapshot: compare with that one. An older
  // tagged version would look stale forever and be re-ingested every day.
  row = rowsById.get(src.id)?.snapshot ?? row;
  if (plan.commit && row.source_commit === plan.commit) return { reason: null, entry };
  // ponytail: non-tag plans are snapshots of a moving HEAD/branch. Within the
  // 7-day window, defer re-ingest (batched weekly per library) instead of
  // chasing every upstream commit; tag plans above still refresh immediately.
  const ageDays = (Date.now() - new Date(row.indexed_at).getTime()) / 86_400_000;
  if (plan.commit && ageDays <= MAX_AGE_DAYS) return { reason: null, entry };
  return { reason: `HEAD moved (${String(row.source_commit ?? "?").slice(0, 8)} -> ${String(plan.commit ?? "?").slice(0, 8)}, indexed ${Math.floor(ageDays)}d ago)`, entry };
}

const stale = [];
const planMap = {};
let cursor = 0;
async function worker() {
  while (cursor < sources.length) {
    const src = sources[cursor++];
    let reason = null, entry = null;
    try {
      ({ reason, entry } = await staleReason(src));
    } catch (e) {
      reason = `check failed (${String(e?.message ?? e).split("\n")[0]}), re-ingest to be safe`;
    }
    if (entry) planMap[src.id] = entry;
    if (reason) {
      stale.push(src.id);
      console.log(`STALE ${src.id}  ${reason}`);
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

// Oldest indexed first (never-indexed / failed checks have no date -> first):
// run.mjs respects this order and slices to INGEST_LIMIT, so when more
// libraries are stale than one run ingests, the longest-behind go first and
// the rest are picked up by the next run.
stale.sort((a, b) => String(indexedAtById.get(a) ?? "").localeCompare(String(indexedAtById.get(b) ?? "")));

// Pass resolved versions/plans to run.mjs (same CI job) so ingest does not
// re-resolve every registry upstream minutes after the check. Best-effort:
// run.mjs ignores missing/stale (>1h) plans and resolves itself.
try {
  writeFileSync(
    process.env.EDITIO_STALE_PLAN || join(root, ".editio-stale-plan.json"),
    JSON.stringify({ generated_at: new Date().toISOString(), libs: planMap }),
  );
} catch (e) {
  console.log(`(stale plan not written: ${String(e?.message ?? e).split("\n")[0]})`);
}

const csv = stale.join(",");
console.log(`STALE_CSV=${csv}`);
console.log(`checked ${sources.length}, stale ${stale.length}`);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `stale=${csv}\ncount=${stale.length}\n`);
}
