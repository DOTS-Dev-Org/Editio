/**
 * docs7 — Context7-style documentation API on Cloudflare Workers + D1 (FTS5).
 *
 * Public:
 *   GET /v1/search?libraryName=&query=      resolve library -> libraryId
 *   GET /v1/libraries?q=                    browse
 *   GET /v1/versions?libraryId=
 *   GET /v1/docs?libraryId=&query=&version=&lang=&limit=
 *   GET /v1/section?libraryId=&key=
 *   GET /v1/stats
 *
 * Admin (X-Admin-Token):
 *   POST /v1/admin/ingest                   push chunks
 */

interface Env {
  DB: D1Database;
  ADMIN_TOKEN?: string;
  DOCS_API_KEY?: string;
  CACHE_TTL?: string;
}

type Match = "exact" | "minor" | "major" | "latest" | "none";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization,content-type,x-admin-token",
  "access-control-allow-methods": "GET,POST,OPTIONS",
};

const MAX_SECTION_CHARS = 3200;
const MAX_TOTAL_CHARS = 16000;

function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  });
}

function err(message: string, status = 400, code = "bad_request") {
  return json({ ok: false, error: { code, message } }, status);
}

/* ------------------------------------------------------------------ */
/* semver                                                              */
/* ------------------------------------------------------------------ */

function parseVersion(v: string): { major: number; minor: number; patch: number; pre: string } | null {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+](.*))?$/.exec(v.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    pre: m[4] ?? "",
  };
}

function cmpVersion(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa && !pb) return a.localeCompare(b);
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1; // release > prerelease
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

interface VersionRow {
  version: string;
  major: number | null;
}

async function resolveVersion(
  db: D1Database,
  libraryId: string,
  requested?: string,
): Promise<{ served: string | null; match: Match; available: string[] }> {
  const { results } = await db
    .prepare(`SELECT version, major FROM versions WHERE library_id = ? AND status = 'ready'`)
    .bind(libraryId)
    .all<VersionRow>();

  const rows = results ?? [];
  const available = rows.map((r) => r.version).sort(cmpVersion).reverse();
  if (!rows.length) return { served: null, match: "none", available };

  const latest = available[0];
  const req = (requested ?? "").trim().replace(/^v/, "");
  if (!req) return { served: latest, match: "latest", available };

  // exact
  const exact = available.find((v) => v === req || v.replace(/^v/, "") === req);
  if (exact) return { served: exact, match: "exact", available };

  const want = parseVersion(req);
  if (want) {
    // minor: 5.9.x
    const minorHits = rows
      .filter((r) => {
        const p = parseVersion(r.version);
        return p && p.major === want.major && p.minor === want.minor;
      })
      .map((r) => r.version)
      .sort(cmpVersion)
      .reverse();
    if (minorHits.length) return { served: minorHits[0], match: "minor", available };

    // major: 5.x
    const majorHits = rows
      .filter((r) => (r.major ?? parseVersion(r.version)?.major) === want.major)
      .map((r) => r.version)
      .sort(cmpVersion)
      .reverse();
    if (majorHits.length) return { served: majorHits[0], match: "major", available };
  }

  return { served: latest, match: "latest", available };
}

/* ------------------------------------------------------------------ */
/* FTS helpers                                                         */
/* ------------------------------------------------------------------ */

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "to", "of", "in", "on", "at", "for",
  "with", "and", "or", "how", "do", "does", "did", "can", "could", "should", "would", "i", "you",
  "my", "we", "it", "its", "this", "that", "these", "those", "what", "when", "where", "which",
  "from", "by", "as", "not", "but", "if", "then", "than", "there", "their", "use", "using",
]);

function queryTerms(q: string, max = 12): string[] {
  const parts: string[] = [];
  for (const raw of q.split(/[^\p{L}\p{N}_$#.]+/u)) {
    const t = raw.replace(/^[._]+|[._]+$/g, "");
    if (!t) continue;
    // camelCase / PascalCase → subwords ("useEffect" → useEffect, use, effect)
    const sub = t.split(/(?<=[a-z0-9])(?=[A-Z])/);
    parts.push(t.toLowerCase(), ...sub.map((s) => s.toLowerCase()));
  }
  const uniq = [...new Set(parts.filter((t) => t.length >= 2 && t.length <= 40))];
  const filtered = uniq.filter((t) => !STOPWORDS.has(t));
  const terms = filtered.length ? filtered : uniq;
  return terms.slice(0, max);
}

function buildMatch(q: string): string {
  return queryTerms(q)
    .map((t) => `"${t.replace(/"/g, "")}"*`)
    .join(" OR ");
}

/* ------------------------------------------------------------------ */
/* library resolution                                                  */
/* ------------------------------------------------------------------ */

interface LibraryRow {
  id: string;
  name: string;
  description: string | null;
  homepage: string | null;
  repo: string | null;
  license: string | null;
  popularity: number;
  latest_version?: string | null;
  alias?: string | null;
}

async function resolveLibraries(db: D1Database, needle: string, limit = 8) {
  const n = needle.trim().toLowerCase();
  if (!n) return [];
  const like = `%${n}%`;
  const { results } = await db
    .prepare(
      `SELECT DISTINCT l.* FROM libraries l
        LEFT JOIN aliases a ON a.library_id = l.id
        WHERE lower(l.name) LIKE ?1
           OR lower(l.id)   LIKE ?1
           OR a.alias       LIKE ?1
        LIMIT 60`,
    )
    .bind(like)
    .all<LibraryRow>();

  const rows = results ?? [];
  if (!rows.length) return [];

  const scored = rows.map((row) => {
    const name = row.name.toLowerCase();
    const id = row.id.toLowerCase();
    const bare = id.replace(/^\//, "");
    let score = 0;
    if (bare === n || id === n) score = 100;
    else if (name === n) score = 96;
    else if (name.startsWith(n)) score = 78;
    else if (bare.endsWith(`/${n}`)) score = 74;
    else if (bare.startsWith(`${n}/`) || bare.includes(`/${n}`)) score = 66;
    else if (name.includes(n)) score = 52;
    score += Math.min(20, row.popularity ?? 0);
    return { row, score };
  });
  scored.sort((a, b) => b.score - a.score || a.row.name.length - b.row.name.length);

  const top = scored.slice(0, limit);
  const withVersions = await Promise.all(
    top.map(async ({ row, score }) => {
      const v = await db
        .prepare(`SELECT version FROM versions WHERE library_id = ? AND status='ready' ORDER BY indexed_at DESC LIMIT 1`)
        .bind(row.id)
        .first<{ version: string }>();
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        homepage: row.homepage,
        license: row.license,
        latest_version: v?.version ?? null,
        score,
      };
    }),
  );
  return withVersions;
}

/* ------------------------------------------------------------------ */
/* handlers                                                            */
/* ------------------------------------------------------------------ */

async function handleSearch(url: URL, env: Env) {
  const libraryName = url.searchParams.get("libraryName") ?? url.searchParams.get("q") ?? "";
  if (!libraryName.trim()) return err("libraryName is required");
  const libraries = await resolveLibraries(env.DB, libraryName);
  return json({ ok: true, query: libraryName, libraries });
}

async function handleLibraries(url: URL, env: Env) {
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q) return handleSearch(url, env);
  const { results } = await env.DB.prepare(
    `SELECT l.id, l.name, l.description, l.homepage, l.license,
            (SELECT version FROM versions v WHERE v.library_id=l.id AND v.status='ready'
              ORDER BY v.indexed_at DESC LIMIT 1) AS latest_version,
            (SELECT COUNT(*) FROM versions v2 WHERE v2.library_id=l.id AND v2.status='ready') AS version_count
       FROM libraries l ORDER BY l.popularity DESC, l.name LIMIT 500`,
  ).all();
  return json({ ok: true, count: results?.length ?? 0, libraries: results ?? [] });
}

async function handleVersions(url: URL, env: Env) {
  const libraryId = url.searchParams.get("libraryId");
  if (!libraryId) return err("libraryId is required");
  const lib = await env.DB.prepare(`SELECT id, name, license FROM libraries WHERE id = ?`)
    .bind(libraryId)
    .first();
  if (!lib) return err(`unknown libraryId: ${libraryId}`, 404, "library_not_found");
  const { results } = await env.DB.prepare(
    `SELECT version, major, status, chunk_count, indexed_at, source_commit
       FROM versions WHERE library_id = ? AND status='ready'`,
  )
    .bind(libraryId)
    .all();
  const versions = (results ?? []).sort((a: any, b: any) => cmpVersion(b.version, a.version));
  return json({ ok: true, library: lib, latest: versions[0]?.version ?? null, versions });
}

const CHUNK_COLS = `c.key, c.title, c.heading_path, c.page, c.anchor, c.lang, c.kind, c.source_url, c.content, c.version AS served_chunk_version`;

async function runSearch(
  env: Env,
  args: {
    libraryId: string;
    query: string;
    versions: string[];
    lang?: string;
    limit: number;
  },
) {
  const terms = queryTerms(args.query);
  if (!terms.length) return { sections: [] as any[] };

  // OR retrieval + coverage rerank: strict AND loses sections that use only
  // part of a multi-word intent ("proxy middleware request headers").
  const match = buildMatch(args.query);
  if (!match) return { sections: [] as any[] };
  const placeholders = args.versions.map(() => "?").join(",");
  const fetchLimit = Math.min(120, Math.max(30, args.limit * 16));
  const sql = `
    SELECT ${CHUNK_COLS}, -bm25(chunks_fts, 12.0, 5.0, 1.0, 2.0) AS bm
      FROM chunks_fts
      JOIN chunks c ON c.id = chunks_fts.rowid
     WHERE chunks_fts MATCH ?
       AND c.library_id = ?
       AND c.version IN (${placeholders})
     ORDER BY bm DESC
     LIMIT ?`;

  const { results } = await env.DB.prepare(sql)
    .bind(match, args.libraryId, ...args.versions, fetchLimit)
    .all<any>();
  let rows = results ?? [];

  const lowValue = /version history|changelog|release notes|breaking change|upgrade guide/i;
  const phrase = terms.join(" ");

  rows = rows
    .map((r) => {
      const title = String(r.title ?? "").toLowerCase();
      const head = `${title} ${String(r.heading_path ?? "").toLowerCase()}`;
      const body = String(r.content ?? "").toLowerCase();
      const page = String(r.page ?? "").toLowerCase();
      let cov = 0;
      for (const t of terms) {
        if (head.includes(t)) cov += 2;
        else if (body.includes(t)) cov += 1;
      }
      const coverage = cov / (terms.length * 2);
      const base = Math.max(Number(r.bm ?? 1), 0.5);
      let score = base * (0.25 + 1.75 * coverage);
      if (terms.length > 1 && body.includes(phrase)) score += base * 0.5;
      // the page path is a strong topical signal (…/file-conventions/proxy)
      if (terms.some((t) => page.includes(t))) score *= 1.35;
      if (/upgrading|migration|whatsnew|release-notes|changelog|go1\.\d+/.test(page)) score *= 0.4;
      if (lowValue.test(title)) score *= 0.3;
      if (r.kind === "code") score *= 1.05;
      return { ...r, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);

  if (args.lang) {
    const want = args.lang.toLowerCase();
    rows = rows.sort(
      (a, b) =>
        ((b.lang ?? "").toLowerCase() === want ? 1 : 0) - ((a.lang ?? "").toLowerCase() === want ? 1 : 0) ||
        b.score - a.score,
    );
  }

  return { sections: rows.slice(0, args.limit) };
}

async function handleDocs(url: URL, env: Env) {
  const libraryId = url.searchParams.get("libraryId");
  const query = (url.searchParams.get("query") ?? url.searchParams.get("q") ?? "").trim();
  if (!libraryId) return err("libraryId is required (e.g. /vercel/next.js)");
  if (!query) return err("query is required");

  const lang = url.searchParams.get("lang") ?? undefined;
  const limit = Math.min(10, Math.max(1, Number(url.searchParams.get("limit") ?? 5) || 5));

  const lib = await env.DB.prepare(
    `SELECT id, name, homepage, license, repo FROM libraries WHERE id = ?`,
  )
    .bind(libraryId)
    .first<any>();
  if (!lib) return err(`unknown libraryId: ${libraryId}`, 404, "library_not_found");

  const requested = url.searchParams.get("version") ?? undefined;
  const resolved = await resolveVersion(env.DB, libraryId, requested);
  if (!resolved.served) {
    return err(`no indexed version for ${libraryId}`, 404, "no_versions");
  }

  const versions = [resolved.served];
  const { sections } = await runSearch(env, { libraryId, query, versions, lang, limit });

  let budget = MAX_TOTAL_CHARS;
  const out = sections.map((s: any) => {
    let content = String(s.content ?? "");
    const truncated = content.length > MAX_SECTION_CHARS || content.length > budget;
    if (content.length > MAX_SECTION_CHARS) content = content.slice(0, MAX_SECTION_CHARS);
    if (content.length > budget) content = content.slice(0, Math.max(0, budget));
    budget -= content.length;
    return {
      title: s.title,
      path: s.page,
      anchor: s.anchor,
      heading_path: s.heading_path,
      version: s.served_chunk_version,
      lang: s.lang,
      kind: s.kind,
      source_url: s.source_url,
      content,
      truncated,
      score: Number(s.score ?? 0),
    };
  });

  return json({
    ok: true,
    library: { id: lib.id, name: lib.name, homepage: lib.homepage, license: lib.license },
    requested_version: requested ?? null,
    served_version: resolved.served,
    match: requested ? resolved.match : "latest",
    available_versions: resolved.available.slice(0, 10),
    query,
    sections: out,
  });
}

async function handleSection(url: URL, env: Env) {
  const key = url.searchParams.get("key");
  const libraryId = url.searchParams.get("libraryId");
  if (!key) return err("key is required");
  const row = await env.DB.prepare(
    `SELECT c.*, l.name AS library_name, l.license FROM chunks c
       JOIN libraries l ON l.id = c.library_id
      WHERE c.key = ? AND (? IS NULL OR c.library_id = ?)`,
  )
    .bind(key, libraryId, libraryId)
    .first<any>();
  if (!row) return err("section not found", 404, "section_not_found");
  return json({
    ok: true,
    library: { id: row.library_id, name: row.library_name, license: row.license },
    version: row.version,
    title: row.title,
    path: row.page,
    anchor: row.anchor,
    heading_path: row.heading_path,
    source_url: row.source_url,
    content: row.content,
  });
}

async function handleStats(env: Env) {
  const libs = await env.DB.prepare(`SELECT COUNT(*) AS n FROM libraries`).first<any>();
  const vers = await env.DB.prepare(`SELECT COUNT(*) AS n FROM versions WHERE status='ready'`).first<any>();
  const chunks = await env.DB.prepare(`SELECT COUNT(*) AS n FROM chunks`).first<any>();
  const bytes = await env.DB.prepare(`SELECT COALESCE(SUM(length(content)),0) AS n FROM chunks`).first<any>();
  return json({
    ok: true,
    libraries: libs?.n ?? 0,
    versions: vers?.n ?? 0,
    chunks: chunks?.n ?? 0,
    content_bytes: bytes?.n ?? 0,
  });
}

/* ------------------------------------------------------------------ */
/* admin                                                               */
/* ------------------------------------------------------------------ */

function adminOk(req: Request, env: Env) {
  if (!env.ADMIN_TOKEN) return false;
  return req.headers.get("x-admin-token") === env.ADMIN_TOKEN;
}

async function handleIngest(req: Request, env: Env) {
  if (!adminOk(req, env)) return err("unauthorized", 401, "unauthorized");
  let body: any;
  try {
    body = await req.json();
  } catch {
    return err("invalid JSON body");
  }

  const lib = body.library;
  const version = body.version;
  if (!lib?.id || !lib?.name) return err("library.id and library.name required");
  if (!version) return err("version required");

  const major = body.major ?? parseVersion(String(version))?.major ?? null;
  const now = new Date().toISOString();
  const chunks: any[] = Array.isArray(body.chunks) ? body.chunks : [];

  const stmts: D1PreparedStatement[] = [];

  stmts.push(
    env.DB.prepare(
      `INSERT INTO libraries (id, name, description, homepage, repo, license, source_url, popularity, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name,
         description=COALESCE(excluded.description, libraries.description),
         homepage=COALESCE(excluded.homepage, libraries.homepage),
         repo=COALESCE(excluded.repo, libraries.repo),
         license=COALESCE(excluded.license, libraries.license),
         source_url=COALESCE(excluded.source_url, libraries.source_url),
         updated_at=excluded.updated_at`,
    ).bind(
      lib.id,
      lib.name,
      lib.description ?? null,
      lib.homepage ?? null,
      lib.repo ?? null,
      lib.license ?? null,
      lib.source_url ?? null,
      lib.popularity ?? 0,
      now,
    ),
  );

  const aliases: string[] = Array.isArray(lib.aliases) ? lib.aliases : [];
  for (const a of aliases.slice(0, 24)) {
    const alias = String(a).toLowerCase().trim();
    if (!alias) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO aliases (alias, library_id) VALUES (?, ?)
         ON CONFLICT(alias) DO UPDATE SET library_id=excluded.library_id`,
      ).bind(alias, lib.id),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO versions (library_id, version, major, status, source_commit, chunk_count, indexed_at)
       VALUES (?, ?, ?, 'pending', ?, 0, NULL)
       ON CONFLICT(library_id, version) DO UPDATE SET
         major=excluded.major,
         source_commit=COALESCE(excluded.source_commit, versions.source_commit)`,
    ).bind(lib.id, String(version), major, body.source_commit ?? null),
  );

  if (body.replace) {
    // one indexed version per library: docs track the upstream default branch
    stmts.push(env.DB.prepare(`DELETE FROM chunks WHERE library_id = ?`).bind(lib.id));
    stmts.push(
      env.DB.prepare(`DELETE FROM versions WHERE library_id = ? AND version <> ?`).bind(lib.id, String(version)),
    );
  }

  for (const c of chunks) {
    if (!c?.content) continue;
    const key = String(c.key ?? `${lib.id}@${version}:${c.page ?? "index"}#${c.anchor ?? ""}`);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO chunks (key, library_id, version, major, title, heading_path, page, anchor, lang, kind, source_url, content)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO NOTHING`,
      ).bind(
        key,
        lib.id,
        String(version),
        major,
        c.title ?? null,
        c.heading_path ?? null,
        c.page ?? null,
        c.anchor ?? null,
        c.lang ?? null,
        c.kind ?? "prose",
        c.source_url ?? null,
        String(c.content).slice(0, 12000),
      ),
    );
  }

  try {
    await env.DB.batch(stmts);
  } catch (e: any) {
    return err(`d1 batch failed: ${e?.message ?? e}`, 500, "d1_error");
  }

  let count: number | undefined;
  if (body.finalize) {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(length(content)),0) AS b FROM chunks WHERE library_id=? AND version=?`,
    )
      .bind(lib.id, String(version))
      .first<any>();
    count = row?.n ?? 0;
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE versions SET status='ready', chunk_count=?, indexed_at=? WHERE library_id=? AND version=?`,
      ).bind(count, now, lib.id, String(version)),
      env.DB.prepare(
        `UPDATE libraries SET popularity = (SELECT COUNT(*) FROM versions v WHERE v.library_id=libraries.id AND v.status='ready') WHERE id=?`,
      ).bind(lib.id),
      env.DB.prepare(
        `INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at)
         VALUES (?, ?, 'ready', ?, ?, NULL, ?)`,
      ).bind(lib.id, String(version), count, row?.b ?? 0, now),
    ]);
  }

  return json({ ok: true, library: lib.id, version, received: chunks.length, chunk_count: count ?? null });
}

/* ------------------------------------------------------------------ */
/* router                                                              */
/* ------------------------------------------------------------------ */

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });

    try {
      if (url.pathname === "/" || url.pathname === "/health") {
        return json({
          ok: true,
          name: "docs7",
          description: "Context7-style, version-aware documentation API (D1 FTS5)",
          endpoints: [
            "/v1/search?libraryName=&query=",
            "/v1/libraries?q=",
            "/v1/versions?libraryId=",
            "/v1/docs?libraryId=&query=&version=&lang=&limit=",
            "/v1/section?libraryId=&key=",
            "/v1/stats",
          ],
        });
      }

      // optional shared-key gate
      if (env.DOCS_API_KEY) {
        const auth = req.headers.get("authorization") ?? "";
        const provided = auth.replace(/^Bearer\s+/i, "") || url.searchParams.get("key") || "";
        if (provided !== env.DOCS_API_KEY) return err("unauthorized", 401, "unauthorized");
      }

      if (req.method === "POST" && url.pathname === "/v1/admin/ingest") {
        return await handleIngest(req, env);
      }

      if (req.method !== "GET") return err("method not allowed", 405, "method_not_allowed");

      if (url.pathname === "/v1/search") return await handleSearch(url, env);
      if (url.pathname === "/v1/libraries") return await handleLibraries(url, env);
      if (url.pathname === "/v1/versions") return await handleVersions(url, env);
      if (url.pathname === "/v1/section") return await handleSection(url, env);
      if (url.pathname === "/v1/stats") return await handleStats(env);

      if (url.pathname === "/v1/docs") {
        const cache = caches.default;
        const cacheKey = new Request(url.toString(), { method: "GET" });
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
        const res = await handleDocs(url, env);
        if (res.status === 200) {
          const ttl = Number(env.CACHE_TTL ?? 3600);
          const cached = new Response(res.clone().body, res);
          cached.headers.set("cache-control", `public, max-age=${ttl}`);
          ctx.waitUntil(cache.put(cacheKey, cached.clone()));
        }
        return res;
      }

      return err("not found", 404, "not_found");
    } catch (e: any) {
      return err(e?.message ?? String(e), 500, "internal_error");
    }
  },
};
