/**
 * Write parsed chunks straight into D1 (REST API) — same SQL the Worker's
 * former /v1/admin/ingest handler ran, so D1 billing is unchanged. The Worker
 * has no public endpoint any more.
 */
import { d1Batch, d1All, assertWriteBudget } from "./d1.mjs";

// ponytail: 40 stays — it was the earlier size; 40-chunk batches kept 93
// libraries inside the daily D1 write quota, while larger batches have not
// been measured against the quota. Raise only after measuring.
const BATCH = 40;
// Measured: a chunk insert writes 3 rows (table + index + FTS); replacing a
// library also deletes its old chunks (~3 rows each). Used for the budget check.
const ROWS_PER_CHUNK = 6;

function majorOf(version) {
  const m = /^v?(\d+)/.exec(String(version));
  return m ? Number(m[1]) : null;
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
    const bytes = valid.reduce((n, c) => n + String(c.content).length, 0);
    await assertWriteBudget(valid.length * ROWS_PER_CHUNK + 50);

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
                sql: `INSERT OR IGNORE INTO versions (library_id, version, major, status, source_commit, chunk_count, indexed_at)
                      VALUES (?, ?, ?, 'ready', ?, ?, ?)`,
                params: [lib.id, version, major, sourceCommit ?? null, valid.length, now()],
              }
            : {
                sql: `INSERT INTO versions (library_id, version, major, status, source_commit, chunk_count, indexed_at)
                      VALUES (?, ?, ?, 'pending', ?, 0, NULL)
                      ON CONFLICT(library_id, version) DO UPDATE SET
                        major=excluded.major,
                        source_commit=COALESCE(excluded.source_commit, versions.source_commit)`,
                params: [lib.id, version, major, sourceCommit ?? null],
              },
        );
        if (!append) {
          // one indexed version per library: docs track the upstream default branch
          stmts.push({ sql: `DELETE FROM chunks WHERE library_id = ?`, params: [lib.id] });
          stmts.push({ sql: `DELETE FROM versions WHERE library_id = ? AND version <> ?`, params: [lib.id, version] });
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
      const t = now();
      await d1Batch([
        {
          sql: `UPDATE versions SET status='ready', chunk_count=?, indexed_at=? WHERE library_id=? AND version=?`,
          params: [row?.n ?? 0, t, lib.id, version],
        },
        {
          sql: `INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at) VALUES (?, ?, 'ready', ?, ?, NULL, ?)`,
          params: [lib.id, version, row?.n ?? 0, row?.b ?? 0, t],
        },
      ]);
    }
    return sent;
  }

  return { pushLibrary };
}
