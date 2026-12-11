#!/usr/bin/env node
/**
 * sql-check.mjs — validates the worker's SQL against a real SQLite + FTS5
 * schema without touching D1 (D1 free tier counts every row read).
 *
 *   node scripts/sql-check.mjs
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(join(ROOT, "schema.sql"), "utf8"));

const lib = { id: "/acme/widgets", name: "Widgets", license: "MIT", homepage: "https://example.test" };
const version = "1.2.3";

db.prepare(`INSERT INTO libraries (id,name,license,homepage) VALUES (?,?,?,?)`).run(
  lib.id,
  lib.name,
  lib.license,
  lib.homepage,
);
db.prepare(`INSERT INTO versions (library_id,version,major,status,chunk_count,indexed_at) VALUES (?,?,?,?,?,?)`).run(
  lib.id,
  version,
  1,
  "ready",
  4,
  new Date().toISOString(),
);

const chunks = [
  { key: "k1", title: "useWidget", page: "reference/use-widget", hp: "useWidget", body: "```ts\nfunction useWidget(options): Widget\n```" },
  { key: "k2", title: "Overview", page: "reference/functions/useWidget", hp: "Overview", body: "useWidget returns a widget handle." },
  { key: "k3", title: "How `useWidget` queuing works", page: "reference/functions/useWidget", hp: "How `useWidget` queuing works", body: "Deep dive about queuing." },
  { key: "k4", title: "Migrating to v2", page: "guides/migrating-to-v2", hp: "Migrating to v2", body: "useWidget changed in v2." },
];

const ins = db.prepare(
  `INSERT INTO chunks (key,library_id,version,title,heading_path,page,anchor,lang,kind,source_url,content)
   VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
);
for (const c of chunks) {
  ins.run(c.key, lib.id, version, c.title, c.hp, c.page, c.key, "ts", "prose", "https://example.test", c.body);
}

const CHUNK_COLS = `c.key, c.title, c.heading_path, c.page, c.anchor, c.lang, c.kind, c.source_url, c.content, c.version AS served_chunk_version`;
const VERSIONS = [version];
const ph = VERSIONS.map(() => "?").join(",");

const checks = [];

// 1. main retrieval query
try {
  const rows = db
    .prepare(
      `SELECT ${CHUNK_COLS}, -bm25(chunks_fts, 12.0, 5.0, 1.0, 2.0) AS bm
         FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
        WHERE chunks_fts MATCH ? AND c.library_id = ? AND c.version IN (${ph})
        ORDER BY bm DESC LIMIT ?`,
    )
    .all(`"usewidget"* OR "use"* OR "widget"*`, lib.id, ...VERSIONS, 30);
  checks.push({ name: "main FTS retrieval", ok: rows.length > 0, detail: `${rows.length} rows` });
} catch (e) {
  checks.push({ name: "main FTS retrieval", ok: false, detail: e.message });
}

// 2. title-scoped anchor query (replaces the old LIKE full scan)
for (const term of ["usewidget", "use"]) {
  try {
    const rows = db
      .prepare(
        `SELECT ${CHUNK_COLS}, 1.0 AS bm
           FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
          WHERE chunks_fts MATCH ? AND c.library_id = ? AND c.version IN (${ph})
          LIMIT 12`,
      )
      .all(`title : "${term}"*`, lib.id, ...VERSIONS);
    checks.push({
      name: `title anchor "${term}"`,
      ok: rows.length > 0,
      detail: rows.map((r) => r.title).join(" | ") || "no rows",
    });
  } catch (e) {
    checks.push({ name: `title anchor "${term}"`, ok: false, detail: e.message });
  }
}

// 3. version resolution
try {
  const rows = db
    .prepare(`SELECT version, major FROM versions WHERE library_id = ? AND status = 'ready'`)
    .all(lib.id);
  checks.push({ name: "version resolution", ok: rows.length === 1, detail: JSON.stringify(rows) });
} catch (e) {
  checks.push({ name: "version resolution", ok: false, detail: e.message });
}

// 4. stats
try {
  const row = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(length(content)),0) AS b FROM chunks WHERE library_id=? AND version=?`)
    .get(lib.id, version);
  checks.push({ name: "stats aggregate", ok: row.n === chunks.length, detail: `n=${row.n} bytes=${row.b}` });
} catch (e) {
  checks.push({ name: "stats aggregate", ok: false, detail: e.message });
}

// 5. maintained content_bytes: backfill once, then /v1/stats sums versions
//    only (no chunks scan). Mirrors handleStats + runMaintenance step 4b.
try {
  db.prepare(
    `UPDATE versions
     SET content_bytes = (SELECT COALESCE(SUM(length(c.content)),0) FROM chunks c WHERE c.library_id = versions.library_id AND c.version = versions.version)
     WHERE status = 'ready' AND content_bytes = 0`,
  ).run();
  const row = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(chunk_count),0) AS c, COALESCE(SUM(content_bytes),0) AS b FROM versions WHERE status='ready'`)
    .get();
  const direct = db.prepare(`SELECT COALESCE(SUM(length(content)),0) AS b FROM chunks`).get();
  checks.push({
    name: "maintained content_bytes",
    ok: row.b === direct.b && row.b > 0,
    detail: `summed=${row.b} direct=${direct.b}`,
  });
} catch (e) {
  checks.push({ name: "maintained content_bytes", ok: false, detail: e.message });
}

let bad = 0;
for (const c of checks) {
  if (!c.ok) bad++;
  console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(26)} ${c.detail}`);
}
console.log(`\n${checks.length - bad}/${checks.length} sql checks passed`);
if (bad) process.exitCode = 1;
