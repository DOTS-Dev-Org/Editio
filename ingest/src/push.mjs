/**
 * Write parsed chunks straight into D1 (REST API) — same SQL the Worker's
 * former /v1/admin/ingest handler ran, so D1 billing is unchanged. There is
 * no public read API (permanent rule, no public Worker URL); clients read
 * static CDN packs built from this same D1.
 */
import { d1Batch, d1All, assertWriteBudget, releaseWriteBudget } from "./d1.mjs";

// Measured 2026-12-11 (Vue docs, 933 chunks): batch 40 push 9.5s (24 calls),
// 200 -> 3.4s (5 calls, ~331KB payload), 400 -> 2.7s. Default 200: most of
// the gain, moderate payload. The write quota counts rows, batch-size
// independent (40M/mo guard in d1.mjs). EDITIO_PUSH_BATCH overrides.
const BATCH = Math.max(1, Number(process.env.EDITIO_PUSH_BATCH || 200));
// Measured: a chunk insert writes 3 rows (table + index + FTS); replacing a
// library also deletes its old chunks (~3 rows each). Used for the budget check.
const ROWS_PER_CHUNK = 6;

function majorOf(version) {
  const m = /^v?(\d+)/.exec(String(version));
  return m ? Number(m[1]) : null;
}

// Retention across versions: keep the newest version per major line, at most
// KEEP_MAJOR_BUCKETS buckets. snapshot-* versions form one bucket and always
// win a slot (they are the docs-HEAD line); it keeps D1/CDN bounded while
// exact/minor/major lookups can still serve a previous major. ponytail: 3
// buckets — raise only with a D1 size/quota check.
export const KEEP_MAJOR_BUCKETS = 3;

function semverKey(version) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(version).trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}

function cmpKey(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** rows: [{version, indexed_at}] -> versions to keep (see policy above). */
export function selectRetainedVersions(rows, keepBuckets = KEEP_MAJOR_BUCKETS) {
  const buckets = new Map(); // bucket -> member rows sorted newest first
  for (const r of rows) {
    const key = semverKey(r.version);
    const bucket = key ? `v${key[0]}` : "snapshot";
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(r);
  }
  const newestOf = (members) =>
    [...members].sort((a, b) => {
      const ka = semverKey(a.version);
      const kb = semverKey(b.version);
      if (ka && kb) return cmpKey(kb, ka) || String(b.indexed_at ?? "").localeCompare(String(a.indexed_at ?? ""));
      return String(b.indexed_at ?? "").localeCompare(String(a.indexed_at ?? ""));
    })[0];
  const ordered = [...buckets.entries()]
    .map(([bucket, members]) => ({ bucket, newest: newestOf(members) }))
    .sort((a, b) => {
      if (a.bucket === "snapshot") return -1;
      if (b.bucket === "snapshot") return 1;
      return cmpKey(semverKey(b.newest.version), semverKey(a.newest.version));
    });
  return ordered.slice(0, keepBuckets).map((b) => b.newest.version);
}

function libraryStmts(lib, append) {
  const vals = [lib.id, lib.name, lib.description ?? null, lib.homepage ?? null, lib.license ?? null, lib.popularity ?? 0];
  const stmts = [
    append
      ? { sql: `INSERT OR IGNORE INTO libraries (id, name, description, homepage, license, popularity) VALUES (?, ?, ?, ?, ?, ?)`, params: vals }
      : {
          sql: `INSERT INTO libraries (id, name, description, homepage, license, popularity)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  name=excluded.name,
                  description=COALESCE(excluded.description, libraries.description),
                  homepage=COALESCE(excluded.homepage, libraries.homepage),
                  license=COALESCE(excluded.license, libraries.license)`,
          params: vals,
        },
  ];
  for (const a of (Array.isArray(lib.aliases) ? lib.aliases : []).slice(0, 24)) {
    const alias = String(a).toLowerCase().trim();
    if (!alias) continue;
    stmts.push(
      append
        ? { sql: `INSERT OR IGNORE INTO aliases (alias, library_id) VALUES (?, ?)`, params: [alias, lib.id] }
        : {
            sql: `INSERT INTO aliases (alias, library_id) VALUES (?, ?)
                  ON CONFLICT(alias) DO UPDATE SET library_id=excluded.library_id`,
            params: [alias, lib.id],
          },
    );
  }
  return stmts;
}

function chunkStmt(c, lib, version, append) {
  const key = String(c.key ?? `${lib.id}@${version}:${c.page ?? "index"}#${c.anchor ?? ""}`);
  return {
    sql: `INSERT ${append ? "OR IGNORE " : ""}INTO chunks (key, library_id, version, title, heading_path, page, anchor, lang, kind, source_url, content)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${append ? "" : " ON CONFLICT(key) DO NOTHING"}`,
    params: [
      key,
      lib.id,
      String(version),
      c.title ?? null,
      c.heading_path ?? null,
      c.page ?? null,
      c.anchor ?? null,
      c.lang ?? null,
      c.kind ?? "prose",
      c.source_url ?? null,
      String(c.content).slice(0, 12000),
    ],
  };
}

// `api`/`adminToken` are accepted and ignored so older callers keep working.
export function makePusher({ append = false } = {}) {
  async function pushLibrary({ library: lib, version, major, sourceCommit, chunks }) {
    if (!lib?.id || !lib?.name) throw new Error("library.id and library.name required");
    if (!version) throw new Error("version required");
    version = String(version);
    major = major ?? majorOf(version);
    const valid = chunks.filter((c) => c?.content);
    if (!valid.length) throw new Error(`zero valid chunks for ${lib.id}@${version} — refusing to publish empty index`);
    const bytes = valid.reduce((n, c) => n + String(c.content).length, 0);
    const plannedRows = valid.length * ROWS_PER_CHUNK + 50;
    await assertWriteBudget(plannedRows);

    try {
    const now = () => new Date().toISOString();
    let sent = 0;
    const total = Math.max(1, Math.ceil(valid.length / BATCH));
    for (let b = 0; b < total; b++) {
      const slice = valid.slice(b * BATCH, (b + 1) * BATCH);
      const stmts = [];
      if (b === 0) {
        stmts.push(...libraryStmts(lib, append));
        stmts.push(
          append
            ? {
                sql: `INSERT OR IGNORE INTO versions (library_id, version, major, status, source_commit, chunk_count, content_bytes, indexed_at)
                      VALUES (?, ?, ?, 'ready', ?, ?, ?, ?)`,
                params: [lib.id, version, major, sourceCommit ?? null, valid.length, bytes, now()],
              }
            : {
                // ponytail: pending rows store the EXPECTED chunk count in
                // chunk_count (finalize overwrites with the actual count).
                // Maintenance promotes only when actual == expected, so a
                // mid-push interruption is distinguishable from a blocked
                // finalize with no schema migration.
                sql: `INSERT INTO versions (library_id, version, major, status, source_commit, chunk_count, indexed_at)
                      VALUES (?, ?, ?, 'pending', ?, ?, NULL)
                      ON CONFLICT(library_id, version) DO UPDATE SET
                        major=excluded.major,
                        chunk_count=excluded.chunk_count,
                        source_commit=COALESCE(excluded.source_commit, versions.source_commit)`,
                params: [lib.id, version, major, sourceCommit ?? null, valid.length],
              },
        );
        if (!append) {
          // Re-ingesting a version replaces only that version's chunks;
          // other retained versions stay servable (retention sweep below).
          stmts.push({ sql: `DELETE FROM chunks WHERE library_id = ? AND version = ?`, params: [lib.id, version] });
        }
      }
      for (const c of slice) stmts.push(chunkStmt(c, lib, version, append));
      await d1Batch(stmts);
      sent += slice.length;
      process.stdout.write(`\r    pushed ${sent}/${valid.length}  `);
    }
    process.stdout.write("\n");

    // finalize
    if (append) {
      try {
        await d1Batch([
          {
            sql: `INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at) VALUES (?, ?, 'ready', ?, ?, NULL, ?)`,
            params: [lib.id, version, valid.length, bytes, now()],
          },
        ]);
      } catch {
        /* audit log is best-effort */
      }
    } else {
      const [row] = await d1All(
        `SELECT COUNT(*) AS n, COALESCE(SUM(length(content)),0) AS b FROM chunks WHERE library_id=? AND version=?`,
        [lib.id, version],
      );
      if (!row?.n || row.n !== valid.length) {
        // Leave the version pending with chunk_count=expected: maintenance
        // must not promote a partial push (actual != expected).
        throw new Error(
          `finalize ${lib.id}@${version}: ${row?.n ?? 0} chunks landed, expected ${valid.length} — leaving pending for re-ingest`,
        );
      }
      const t = now();
      await d1Batch([
        {
          // content_bytes comes from the finalize aggregate above (already
          // fetched for this one version) — no extra query, and /v1/stats
          // never needs a full chunks scan again.
          sql: `UPDATE versions SET status='ready', chunk_count=?, content_bytes=?, indexed_at=? WHERE library_id=? AND version=?`,
          params: [row?.n ?? 0, row?.b ?? 0, t, lib.id, version],
        },
        {
          sql: `INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at) VALUES (?, ?, 'ready', ?, ?, NULL, ?)`,
          params: [lib.id, version, row?.n ?? 0, row?.b ?? 0, t],
        },
      ]);
      // Retention sweep: drop all but the newest version per major bucket
      // (KEEP_MAJOR_BUCKETS buckets; selectRetainedVersions is unit-tested).
      const ready = await d1All(`SELECT version, indexed_at FROM versions WHERE library_id = ? AND status = 'ready'`, [lib.id]);
      const keep = new Set(selectRetainedVersions(ready));
      for (const r of ready) {
        if (keep.has(r.version)) continue;
        await d1Batch([
          { sql: `DELETE FROM chunks WHERE library_id = ? AND version = ?`, params: [lib.id, r.version] },
          { sql: `DELETE FROM versions WHERE library_id = ? AND version = ?`, params: [lib.id, r.version] },
        ]);
        console.log(`    retention: dropped ${lib.id}@${r.version} (kept: ${[...keep].join(", ")})`);
      }
    }
    return sent;
    } finally {
      releaseWriteBudget(plannedRows);
    }
  }

  return { pushLibrary };
}
