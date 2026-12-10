/**
 * editio — version-aware documentation API on Cloudflare Workers + D1 (FTS5).
 *
 * Public:
 *   GET /v1/search?libraryName=             resolve library -> libraryId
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
}

type Match = "exact" | "minor" | "major" | "latest" | "none";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type,x-admin-token",
  "access-control-allow-methods": "GET,POST,OPTIONS",
};

/**
 * Cut a section without leaving an unterminated code fence behind.
 * Truncating mid-block makes the rest of the answer render as code.
 */
function truncateSafe(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  if (max <= 0) return { text: "", cut: true };
  let cut = text.slice(0, max);
  const nl = cut.lastIndexOf("\n");
  if (nl > max * 0.5) cut = cut.slice(0, nl);
  let open = false;
  for (const line of cut.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) open = !open;
  }
  if (open) cut += "\n```";
  return { text: cut + "\n\n…", cut: true };
}

const MAX_SECTION_CHARS = 3200;
const MAX_TOTAL_CHARS = 16000;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...JSON_HEADERS,
      // Workers Cache: 200 yanıtları edge'de 24s tut (ingest purgeEverything
      // ile geçersiz kılıyor); hataları cache'leme.
      "cache-control":
        status === 200 ? "public, max-age=86400, stale-while-revalidate=300" : "no-store",
    },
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

interface VersionRowFull extends VersionRow {
  indexed_at: string | null;
  source_commit: string | null;
}

async function resolveVersion(
  db: D1Database,
  libraryId: string,
  requested?: string,
): Promise<{
  served: string | null;
  match: Match;
  available: string[];
  indexed_at: string | null;
  source_commit: string | null;
}> {
  const { results } = await db
    .prepare(`SELECT version, major, indexed_at, source_commit FROM versions WHERE library_id = ? AND status = 'ready'`)
    .bind(libraryId)
    .all<VersionRowFull>();

  const rows = results ?? [];
  const available = rows.map((r) => r.version).sort(cmpVersion).reverse();
  const meta = (served: string | null) => {
    const row = rows.find((r) => r.version === served);
    return { indexed_at: row?.indexed_at ?? null, source_commit: row?.source_commit ?? null };
  };
  if (!rows.length) return { served: null, match: "none", available, ...meta(null) };

  const latest = available[0];
  const req = (requested ?? "").trim().replace(/^v/, "");
  if (!req) return { served: latest, match: "latest", available, ...meta(latest) };

  // exact
  const exact = available.find((v) => v === req || v.replace(/^v/, "") === req);
  if (exact) return { served: exact, match: "exact", available, ...meta(exact) };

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
    if (minorHits.length) return { served: minorHits[0], match: "minor", available, ...meta(minorHits[0]) };

    // major: 5.x
    const majorHits = rows
      .filter((r) => (r.major ?? parseVersion(r.version)?.major) === want.major)
      .map((r) => r.version)
      .sort(cmpVersion)
      .reverse();
    if (majorHits.length) return { served: majorHits[0], match: "major", available, ...meta(majorHits[0]) };
  }

  return { served: latest, match: "latest", available, ...meta(latest) };
}

/* ------------------------------------------------------------------ */
/* FTS helpers                                                         */
/* ------------------------------------------------------------------ */

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "to", "of", "in", "on", "at", "for",
  "with", "and", "or", "how", "do", "does", "did", "can", "could", "should", "would", "i", "you",
  "my", "we", "it", "its", "this", "that", "these", "those", "what", "when", "where", "which",
  "from", "by", "as", "not", "but", "if", "then", "than", "there", "their",
]);

function buildMatch(q: string): string {
  return queryTermsW(q)
    .map((t) => `"${t.t.replace(/"/g, "")}"*`)
    .join(" OR ");
}

/**
 * Weighted query terms. API identifiers (snake_case, camelCase, dotted,
 * $-prefixed) carry most of the intent, so they outrank filler words like
 * "asyncio" that appear on every page of a library.
 */
interface QTerm {
  t: string;
  w: number;
  ident: boolean;
}

function queryTermsW(q: string): QTerm[] {
  const raw: QTerm[] = [];
  for (const piece of q.split(/[^\p{L}\p{N}_$#.]+/u)) {
    const t = piece.replace(/^[._]+|[._]+$/g, "");
    if (!t) continue;
    const sub = t.split(/(?<=[a-z0-9])(?=[A-Z])/);
    const ident = sub.length > 1 || /[_$#.]/.test(t);
    raw.push({ t: t.toLowerCase(), w: ident ? 3 : 1, ident });
    if (sub.length > 1) {
      for (const s of sub) raw.push({ t: s.toLowerCase(), w: 1, ident: false });
    }
  }
  const byTerm = new Map<string, QTerm>();
  for (const r of raw) {
    if (r.t.length < 2 || r.t.length > 40) continue;
    if (STOPWORDS.has(r.t)) continue;
    const prev = byTerm.get(r.t);
    if (!prev || r.w > prev.w) byTerm.set(r.t, r);
  }
  const terms = [...byTerm.values()].sort((a, b) => b.w - a.w);
  return terms.slice(0, 12);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Human-readable title: drop MDX/JSX/VuePress plumbing. */
function cleanTitle(t: string): string {
  return String(t ?? "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\{#[\w.-]+\}/g, "")
    .replace(/<\/?[A-Za-z][^>]*>/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function normTitle(t: string): string {
  return cleanTitle(t)
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/\s*\(.*$/, "")
    .trim();
}

const QUESTION_TITLE = /^(how|why|what|when|where|which|is|are|does|do|can|should|i'm|i am|my)\b/i;
const QUESTION_QUERY = /^(how|why|what|when|where|which|can|should|do|does|is|are)\b/i;
const JUNK_PAGE = /(^|\/)(security|polic(y|ies)|contribut\w*|licen[cs]e|code[-_]of[-_]conduct|authors|news)(\/|\.|$)/i;
const TRIVIAL_TITLE = /^(overview|introduction|index|contents?|summary|part \d+|untitled)$/i;

/** Offset of the signature line for `ident`, or -1 — the shape an API reference section opens with. */
function signatureAt(content: string, ident: string): number {
  const name = escapeRe(ident);
  const re = new RegExp(
    `(?:^|\\n)\\s*(?:\\.\\.\\s*\\w+::\\s*|(?:async\\s+)?(?:def|function|class|const|let|var|type|interface|fn|func|pub\\s+fn)\\s+|export\\s+(?:default\\s+)?(?:function|class|const)\\s+)?\\$?${name}\\s*[(<]`,
    "i",
  );
  const m = re.exec(content);
  return m ? m.index : -1;
}

function hasSignature(content: string, ident: string): boolean {
  return signatureAt(content, ident) >= 0;
}

/**
 * Serve-time normalization so every source reads the same way to an agent:
 *  - RST `.. code-block:: lang` / `::` literal blocks → fenced blocks
 *  - RST roles (`:class:`X``, `:meth:`X``) → inline code
 *  - RST directives (`.. function::`, `.. versionadded::`, `.. note::`) → text
 *  - MDX wrapper tags alone on a line (`<DeepDive>`, `</Note>`) → dropped
 * Already-fenced code is copied verbatim and never rewritten.
 */
const SIG_DIRECTIVE =
  /^(async function|function|method|class|classmethod|staticmethod|attribute|data|exception|decorator|property|type|coroutine)$/;

/**
 * Collect the indented block that follows a directive header.
 * Returns the block dedented, or null when nothing is indented under `baseIndent`.
 */
function takeIndented(
  lines: string[],
  start: number,
  baseIndent: number,
): { body: string[]; end: number } | null {
  let i = start;
  while (i < lines.length && lines[i].trim() === "") i++;
  if (i >= lines.length) return null;
  const indent = lines[i].match(/^\s*/)?.[0].length ?? 0;
  if (indent <= baseIndent) return null;
  const body: string[] = [];
  let end = i - 1;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "") {
      body.push("");
      continue;
    }
    const ind = l.match(/^\s*/)?.[0].length ?? 0;
    if (ind < indent) break;
    body.push(l.slice(indent));
    end = i;
  }
  while (body.length && body.at(-1) === "") body.pop();
  return { body, end };
}

function renderBlocks(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // an existing fence: copy through to its closing marker
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      out.push(line);
      let closed = false;
      for (let j = i + 1; j < lines.length; j++) {
        out.push(lines[j]);
        if (new RegExp(`^\\s*${fence[1]}`).test(lines[j])) {
          closed = true;
          i = j;
          break;
        }
      }
      if (!closed) out.push(fence[1]);
      i = Math.min(i, lines.length - 1);
      continue;
    }

    // RST code block
    const cb = /^(\s*)\.\.\s+(?:code-block|sourcecode|literalinclude)::\s*([\w+#.-]*)\s*$/.exec(line);
    if (cb) {
      const blk = takeIndented(lines, i + 1, cb[1].length);
      if (blk) {
        out.push("```" + (cb[2] ?? ""));
        out.push(...blk.body);
        out.push("```");
        i = blk.end;
        continue;
      }
      out.push(line);
      continue;
    }

    // any other RST directive
    const dm = /^(\s*)\.\.\s+([\w -]+)::\s*(.*)$/.exec(line);
    if (dm) {
      const kind = dm[2].trim().toLowerCase();
      const arg = dm[3].trim();
      if (SIG_DIRECTIVE.test(kind)) {
        out.push("```");
        out.push(arg);
        out.push("```");
      } else if (/^version(added|changed|removed)$/.test(kind) || kind === "deprecated") {
        if (arg) out.push(`*${kind.replace(/^version/, "").replace(/^./, (c) => c.toUpperCase())}: ${arg}*`);
      } else if (arg) {
        out.push(arg);
      }
      const blk = takeIndented(lines, i + 1, dm[1].length);
      if (blk) {
        out.push(...renderBlocks(blk.body));
        i = blk.end;
      }
      continue;
    }

    // a paragraph ending in "::" introduces a literal block
    const lit = /^(\s*)(.*\S)::\s*$/.exec(line);
    if (lit && !/^(\.\.|https?:)/.test(lit[2].trim())) {
      const intro = lit[2].trimEnd();
      out.push(intro.endsWith(":") ? intro : intro + ":");
      const blk = takeIndented(lines, i + 1, lit[1].length);
      if (blk) {
        out.push("");
        out.push("```");
        out.push(...blk.body);
        out.push("```");
        i = blk.end;
      }
      continue;
    }

    // RST transition rules carry no information
    if (/^\s*[-=*_]{4,}\s*$/.test(line)) continue;

    // MDX wrapper tags alone on a line
    if (/^\s*<\/?[A-Z][A-Za-z0-9]*(\s[^>]*)?>\s*$/.test(line)) continue;

    out.push(line);
  }
  return out;
}

function normalizeContent(text: string): string {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  return renderBlocks(lines)
    .join("\n")
    .replace(/:([a-z][\w.+-]*):`([^`]*)`/g, "`$2`")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ------------------------------------------------------------------ */
/* library resolution                                                  */
/* ------------------------------------------------------------------ */

interface LibraryRow {
  id: string;
  name: string;
  description: string | null;
  homepage: string | null;
  license: string | null;
  popularity: number;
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
  const qterms = queryTermsW(args.query);
  if (!qterms.length) return { sections: [] as any[], quality: "none" as const };

  // OR retrieval + coverage rerank: strict AND loses sections that use only
  // part of a multi-word intent ("proxy middleware request headers").
  const match = buildMatch(args.query);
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

  // Recall safety net: a short section that is *literally titled* with the
  // requested API ("use", "filter()") can sit below the bm25 cut-off because
  // its body is tiny. Pull those in with a title-scoped FTS query — index
  // backed, unlike LIKE '%term%' which scans the whole library.
  const anchors = (qterms.filter((t) => t.ident).length ? qterms.filter((t) => t.ident) : qterms)
    .slice(0, 2)
    .map((t) => t.t);
  if (anchors.length) {
    const seen = new Set(rows.map((r) => r.key));
    for (const a of anchors) {
      const safe = a.replace(/["']/g, "").slice(0, 40);
      if (!safe) continue;
      let extra: any[] = [];
      try {
        const res = await env.DB.prepare(
          `SELECT ${CHUNK_COLS}, 1.0 AS bm
             FROM chunks_fts
             JOIN chunks c ON c.id = chunks_fts.rowid
            WHERE chunks_fts MATCH ?
              AND c.library_id = ?
              AND c.version IN (${placeholders})
            LIMIT 12`,
        )
          .bind(`title : "${safe}"*`, args.libraryId, ...args.versions)
          .all<any>();
        extra = res.results ?? [];
      } catch {
        extra = [];
      }
      for (const r of extra) {
        if (!seen.has(r.key)) {
          seen.add(r.key);
          rows.push(r);
        }
      }
    }
  }

  const lowValue = /version history|changelog|release notes|breaking change|upgrade guide/i;
  const phrase = qterms.map((t) => t.t).join(" ");
  const identTerms = qterms.filter((t) => t.ident).map((t) => t.t);
  const totalW = qterms.reduce((n, t) => n + t.w, 0);
  const queryIsQuestion = QUESTION_QUERY.test(args.query.trim());
  let identSeen = false;

  rows = rows
    .map((r) => {
      const rawTitle = String(r.title ?? "");
      const title = cleanTitle(rawTitle).toLowerCase();
      const head = `${title} ${String(r.heading_path ?? "").toLowerCase()}`;
      const body = String(r.content ?? "").toLowerCase();
      const page = String(r.page ?? "").toLowerCase();

      // weighted coverage: an identifier hit outweighs a generic word hit
      let cov = 0;
      for (const t of qterms) {
        if (head.includes(t.t)) cov += t.w * 2;
        else if (body.includes(t.t)) cov += t.w;
      }
      const coverage = cov / (totalW * 2);

      const base = Math.max(Number(r.bm ?? 1), 0.5);
      let score = base * (0.25 + 1.75 * coverage);
      if (qterms.length > 1 && body.includes(phrase)) score += base * 0.5;

      // the page path is a strong topical signal (…/file-conventions/proxy)
      if (qterms.some((t) => page.includes(t.t))) score *= 1.35;

      // an identifier in the section title is the strongest "this is the API
      // page you asked for" signal; without it, deep-dive prose wins on length.
      const nt = normTitle(rawTitle);
      let titleHit = false;
      for (const id of identTerms) {
        if (nt === id) {
          score *= 4.0;
          titleHit = true;
        } else if (nt.startsWith(id)) {
          score *= 2.6;
          titleHit = true;
        } else if (nt.includes(id)) {
          score *= 1.7;
          titleHit = true;
        }
      }
      if (!titleHit) {
        for (const id of identTerms) {
          if (head.includes(id)) {
            score *= 1.35;
            titleHit = true;
            break;
          }
        }
      }
      // plain-word title match ("filter" → "filter()"); weaker than an identifier,
      // and it should not dominate a long, specific query
      if (!titleHit) {
        const plainBoost = qterms.length <= 2 ? 1.6 : qterms.length === 3 ? 1.3 : 1.1;
        for (const t of qterms) {
          if (nt === t.t || nt.startsWith(t.t)) {
            score *= plainBoost;
            titleHit = true;
            break;
          }
        }
      }

      // a section that actually declares the identifier (signature/definition)
      let signature = false;
      for (const id of identTerms) {
        if (body.includes(id)) identSeen = true;
      }
      for (const a of anchors) {
        const at = signatureAt(String(r.content ?? ""), a);
        if (at >= 0) {
          signature = true;
          score *= 1.45;
          // A definition at the very open of the section is its primary topic;
          // the same signature buried later is a mention in passing.
          if (at < 240) score *= 1.2;
          break;
        }
      }

      // deep dives ("How X works", "X vs Y", "I'm getting an error") are second
      // reads; the reference/definition section is what a coding agent needs.
      if (!queryIsQuestion && QUESTION_TITLE.test(nt)) score *= 0.55;
      if (/\bvs\.?\b|versus|different from|compared? to/.test(nt)) score *= 0.75;

      // prefer the documented entry point over deeply nested asides
      const depth = String(r.heading_path ?? "").split("›").length;
      if (depth >= 6) score *= 0.82;
      else if (depth >= 5) score *= 0.9;

      if (TRIVIAL_TITLE.test(nt) && !identTerms.length) score *= 0.8;
      if (JUNK_PAGE.test(page)) score *= 0.3;
      if (/upgrading|migration|whatsnew|release-notes|changelog|go1\.\d+/.test(page)) score *= 0.4;
      if (lowValue.test(title)) score *= 0.3;
      if (r.kind === "code") score *= 1.05;
      // a section whose title *is* the requested name is the answer by
      // construction — unless it lives on a migration/changelog/junk page
      const lowValuePage =
        JUNK_PAGE.test(page) || /upgrading|migrat\w*|whatsnew|release-notes|changelog|go1\.\d+/.test(page);
      // many doc sites title API pages "Overview" and only name the API in the
      // path (…/reference/functions/useQuery); the leaf is just as strong
      const leaf = (page.split("/").pop() ?? "").replace(/[^a-z0-9$]/g, "");
      const pageIsApi = !lowValuePage && anchors.some((a) => leaf === a.replace(/[^a-z0-9$]/g, ""));
      if (pageIsApi) score *= 2.2;
      // Exact = THIS section is the named API (its own title names the anchor),
      // not merely a section on that API's page: page-wide exactness promoted
      // every section of e.g. Next.js .../proxy to one tied score and left
      // top-1 to retrieval order ("Producing a response"). Title-led match
      // counts for any anchor; mere containment only for identifier anchors.
      // The page-level boost above still applies to all sections on the page.
      const exactTitle =
        !lowValuePage &&
        anchors.some(
          (a) =>
            nt === a ||
            nt.startsWith(a) ||
            (identTerms.includes(a) && new RegExp(`(?<![a-z0-9$])${escapeRe(a)}(?![a-z0-9$])`).test(nt)),
        );
      return { ...r, coverage, score, pre: score, pageApi: pageIsApi, exactTitle, signature };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);

  const best = rows[0]?.score ?? 0;
  let promoted = false;
  for (const r of rows) {
    if (r.exactTitle) {
      // No signature sub-tier: the signature boost is already in `pre`, and a
      // flat tier let any incidental exact+signature section outrank the
      // definition section.
      const target = best * 1.2;
      if (r.score < target) {
        r.score = target;
        promoted = true;
      }
    }
  }
  if (promoted)
    rows.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.pageApi ?? false) - Number(a.pageApi ?? false) ||
        b.pre - a.pre ||
        b.coverage - a.coverage,
    );

  if (args.lang) {
    const want = args.lang.toLowerCase();
    rows = rows.sort(
      (a, b) =>
        ((b.lang ?? "").toLowerCase() === want ? 1 : 0) - ((a.lang ?? "").toLowerCase() === want ? 1 : 0) ||
        b.score - a.score ||
        b.pre - a.pre,
    );
  }

  const top = rows.slice(0, args.limit);
  let quality: "strong" | "weak" | "none";
  if (!top.length) quality = "none";
  else if (identTerms.length) quality = identSeen || top[0].exactTitle ? "strong" : "weak";
  // An exact-title top hit is strong even when a second context word never
  // appears in it ("proxy middleware" -> "Proxy function").
  else quality = (top[0]?.coverage ?? 0) >= 0.6 || top[0].exactTitle ? "strong" : "weak";

  return { sections: top, quality };
}

async function handleDocs(url: URL, env: Env) {
  let libraryId = (url.searchParams.get("libraryId") ?? "").trim();
  const query = (url.searchParams.get("query") ?? url.searchParams.get("q") ?? "").trim();
  if (!libraryId) return err("libraryId is required (e.g. /vercel/next.js)");
  if (!query) return err("query is required");

  const lang = url.searchParams.get("lang") ?? undefined;
  const limit = Math.min(10, Math.max(1, Number(url.searchParams.get("limit") ?? 5) || 5));

  let lib = await env.DB.prepare(
    `SELECT id, name, homepage, license FROM libraries WHERE id = ?`,
  )
    .bind(libraryId)
    .first<any>();

  // tolerate a bare name/alias ("python", "next") instead of failing the call
  let resolvedFrom: string | null = null;
  if (!lib) {
    const hits = await resolveLibraries(env.DB, libraryId, 1);
    if (hits.length && (hits[0].score ?? 0) >= 74) {
      const hit = hits[0];
      lib = await env.DB.prepare(
        `SELECT id, name, homepage, license FROM libraries WHERE id = ?`,
      )
        .bind(hit.id)
        .first<any>();
      if (lib) {
        resolvedFrom = libraryId;
        libraryId = lib.id;
      }
    }
  }
  if (!lib) return err(`unknown libraryId: ${libraryId}`, 404, "library_not_found");

  const requested = url.searchParams.get("version") ?? undefined;
  const resolved = await resolveVersion(env.DB, libraryId, requested);
  if (!resolved.served) {
    return err(`no indexed version for ${libraryId}`, 404, "no_versions");
  }

  const versions = [resolved.served];
  const { sections, quality } = await runSearch(env, { libraryId, query, versions, lang, limit });

  let budget = MAX_TOTAL_CHARS;
  const out = sections.map((s: any) => {
    const full = normalizeContent(s.content);
    const cap = Math.max(0, Math.min(MAX_SECTION_CHARS, budget));
    const { text: content, cut } = truncateSafe(full, cap);
    budget -= content.length;
    return {
      title: cleanTitle(s.title),
      path: s.page,
      anchor: s.anchor,
      heading_path: cleanTitle(s.heading_path),
      version: s.served_chunk_version,
      lang: s.lang,
      kind: s.kind,
      source_url: s.source_url,
      content,
      truncated: cut,
      coverage: Number((s.coverage ?? 0).toFixed(3)),
      score: Number(s.score ?? 0),
    };
  });

  return json({
    ok: true,
    library: { id: lib.id, name: lib.name, homepage: lib.homepage, license: lib.license },
    ...(resolvedFrom ? { resolved_from: resolvedFrom } : {}),
    requested_version: requested ?? null,
    served_version: resolved.served,
    indexed_at: resolved.indexed_at,
    source_commit: resolved.source_commit,
    match: requested ? resolved.match : "latest",
    available_versions: resolved.available.slice(0, 10),
    query,
    quality,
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
    content: normalizeContent(row.content),
  });
}

async function handleStats(env: Env) {
  const libs = await env.DB.prepare(`SELECT COUNT(*) AS n FROM libraries`).first<any>();
  // versions.chunk_count is written at ingest finalize, so this avoids a
  // COUNT(*) over the whole chunks table (76k+ rows on every call).
  const vers = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(chunk_count),0) AS c,
            MAX(indexed_at) AS latest_indexed_at, MIN(indexed_at) AS oldest_indexed_at
       FROM versions WHERE status='ready'`,
  ).first<any>();
  const bytes = await env.DB.prepare(`SELECT COALESCE(SUM(length(content)),0) AS n FROM chunks`).first<any>();
  return json({
    ok: true,
    libraries: libs?.n ?? 0,
    versions: vers?.n ?? 0,
    chunks: vers?.c ?? 0,
    content_bytes: bytes?.n ?? 0,
    latest_indexed_at: vers?.latest_indexed_at ?? null,
    oldest_indexed_at: vers?.oldest_indexed_at ?? null,
  });
}

/* ------------------------------------------------------------------ */
/* admin                                                               */
/* ------------------------------------------------------------------ */

function adminOk(req: Request, env: Env) {
  if (!env.ADMIN_TOKEN) return false;
  return req.headers.get("x-admin-token") === env.ADMIN_TOKEN;
}

/**
 * Post-quota repair: clears append-ingest probes, finalizes versions whose
 * finalize batch was blocked by the daily row-read limit, repairs chunk
 * counters, and gives the SwiftUI alias to /apple/swiftui.
 *
 * Idempotent. Runs from the daily cron and from POST /v1/admin/maintenance.
 * Keep in sync with scripts/d1-maintenance.sql.
 */
async function runMaintenance(env: Env) {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM chunks   WHERE library_id LIKE '/test/quota-probe%'`),
    env.DB.prepare(`DELETE FROM versions WHERE library_id LIKE '/test/quota-probe%'`),
    env.DB.prepare(`DELETE FROM aliases  WHERE library_id LIKE '/test/quota-probe%'`),
    env.DB.prepare(`DELETE FROM libraries WHERE id LIKE '/test/quota-probe%'`),
    env.DB.prepare(
      `DELETE FROM chunks WHERE key = '/apple/swiftui@latest:text#landmarks-building-an-app-with-liquid-glass'`,
    ),
    env.DB.prepare(`DELETE FROM chunks WHERE key = '/honojs/hono@4.13.20:best-practices#best-practices'`),
    env.DB.prepare(
      `DELETE FROM chunks
       WHERE key = '/tailwindlabs/tailwindcss.com@4.3.5:background-color#basic-example'
         AND content = 'probe'`,
    ),
    env.DB.prepare(
      `DELETE FROM chunks
       WHERE key = '/tailwindlabs/tailwindcss.com@4.3.5:background-color#basic-example-real'`,
    ),
    env.DB.prepare(
      `UPDATE versions
       SET status = 'ready',
           chunk_count = (SELECT COUNT(*) FROM chunks c WHERE c.library_id = versions.library_id AND c.version = versions.version),
           indexed_at = ?
       WHERE status = 'pending'
         AND EXISTS (SELECT 1 FROM chunks c WHERE c.library_id = versions.library_id AND c.version = versions.version)`,
    ).bind(now),
    env.DB.prepare(
      `UPDATE versions
       SET chunk_count = (SELECT COUNT(*) FROM chunks c WHERE c.library_id = versions.library_id AND c.version = versions.version)
       WHERE status = 'ready'`,
    ),
    env.DB.prepare(`UPDATE aliases SET library_id = '/apple/swiftui' WHERE alias = 'swiftui'`),
    env.DB.prepare(
      `INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at)
       SELECT v.library_id, v.version, 'ready', v.chunk_count,
              COALESCE((SELECT SUM(length(c.content)) FROM chunks c
                        WHERE c.library_id = v.library_id AND c.version = v.version), 0),
              NULL, ?
       FROM versions v
       WHERE v.status = 'ready'
         AND NOT EXISTS (
           SELECT 1 FROM ingest_runs r
           WHERE r.library_id = v.library_id AND r.version = v.version
         )`,
    ).bind(now),
  ]);

  const stats = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM libraries) AS libraries,
            (SELECT COUNT(*) FROM versions) AS versions,
            (SELECT COUNT(*) FROM chunks) AS chunks,
            (SELECT COALESCE(SUM(length(content)),0) FROM chunks) AS content_bytes`,
  ).first<any>();
  console.log(JSON.stringify({ event: "maintenance", ...stats }));
  return stats ?? {};
}

async function purgeCache(ctx: ExecutionContext) {
  try {
    await (ctx as any).cache?.purge?.({ purgeEverything: true });
  } catch (e: any) {
    console.error("cache purge failed", e?.message ?? e);
  }
}

async function handleMaintenance(req: Request, env: Env, ctx: ExecutionContext) {
  if (!adminOk(req, env)) return err("unauthorized", 401, "unauthorized");
  try {
    const stats = await runMaintenance(env);
    await purgeCache(ctx);
    return json({ ok: true, maintenance: "complete", ...stats });
  } catch (e: any) {
    console.error("maintenance failed", e?.message ?? e);
    return err("maintenance failed", 500, "d1_error");
  }
}

async function handlePurge(req: Request, env: Env, ctx: ExecutionContext) {
  if (!adminOk(req, env)) return err("unauthorized", 401, "unauthorized");
  await purgeCache(ctx);
  return json({ ok: true, cache: "purged" });
}

async function handleIngest(req: Request, env: Env, ctx: ExecutionContext) {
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
  // Append-only ingest for a brand-new library: pure INSERTs, no DELETE and no
  // ON CONFLICT reads. Useful when a large re-index would blow the daily D1
  // row-read budget (the normal path scans/deletes before writing).
  const append = Boolean(body.append);
  const totalChunks = Number(body.chunk_count ?? 0);
  const totalBytes = Number(body.bytes ?? 0);

  const stmts: D1PreparedStatement[] = [];

  if (append) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO libraries (id, name, description, homepage, license, popularity)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(
        lib.id,
        lib.name,
        lib.description ?? null,
        lib.homepage ?? null,
        lib.license ?? null,
        lib.popularity ?? 0,
      ),
    );
  } else {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO libraries (id, name, description, homepage, license, popularity)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           description=COALESCE(excluded.description, libraries.description),
           homepage=COALESCE(excluded.homepage, libraries.homepage),
           license=COALESCE(excluded.license, libraries.license)`,
      ).bind(
        lib.id,
        lib.name,
        lib.description ?? null,
        lib.homepage ?? null,
        lib.license ?? null,
        lib.popularity ?? 0,
      ),
    );
  }

  const aliases: string[] = Array.isArray(lib.aliases) ? lib.aliases : [];
  for (const a of aliases.slice(0, 24)) {
    const alias = String(a).toLowerCase().trim();
    if (!alias) continue;
    stmts.push(
      append
        ? env.DB.prepare(`INSERT OR IGNORE INTO aliases (alias, library_id) VALUES (?, ?)`).bind(alias, lib.id)
        : env.DB.prepare(
            `INSERT INTO aliases (alias, library_id) VALUES (?, ?)
             ON CONFLICT(alias) DO UPDATE SET library_id=excluded.library_id`,
          ).bind(alias, lib.id),
    );
  }

  stmts.push(
    append
      ? env.DB.prepare(
          `INSERT OR IGNORE INTO versions (library_id, version, major, status, source_commit, chunk_count, indexed_at)
           VALUES (?, ?, ?, 'ready', ?, ?, ?)`,
        ).bind(lib.id, String(version), major, body.source_commit ?? null, totalChunks, now)
      : env.DB.prepare(
          `INSERT INTO versions (library_id, version, major, status, source_commit, chunk_count, indexed_at)
           VALUES (?, ?, ?, 'pending', ?, 0, NULL)
           ON CONFLICT(library_id, version) DO UPDATE SET
             major=excluded.major,
             source_commit=COALESCE(excluded.source_commit, versions.source_commit)`,
        ).bind(lib.id, String(version), major, body.source_commit ?? null),
  );

  if (body.replace && !append) {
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
      append
        ? env.DB.prepare(
            `INSERT OR IGNORE INTO chunks (key, library_id, version, title, heading_path, page, anchor, lang, kind, source_url, content)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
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
          )
        : env.DB.prepare(
            `INSERT INTO chunks (key, library_id, version, title, heading_path, page, anchor, lang, kind, source_url, content)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(key) DO NOTHING`,
          ).bind(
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
          ),
    );
  }

  try {
    await env.DB.batch(stmts);
  } catch (e: any) {
    console.error("d1 batch failed", e?.message ?? e);
    return err("d1 batch failed", 500, "d1_error");
  }

  let count: number | undefined;
  let bytes: number | undefined;
  if (body.finalize) {
    if (append) {
      // The version row was already written as ready in the first batch, so
      // finalize only needs the pure-write audit row. Never let an audit
      // failure turn a successful ingest into an error.
      count = totalChunks;
      bytes = totalBytes;
      try {
        await env.DB.prepare(
          `INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at)
           VALUES (?, ?, 'ready', ?, ?, NULL, ?)`,
        )
          .bind(lib.id, String(version), count, bytes, now)
          .run();
      } catch {
        /* audit log is best-effort */
      }
    } else {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(length(content)),0) AS b FROM chunks WHERE library_id=? AND version=?`,
      )
        .bind(lib.id, String(version))
        .first<any>();
      count = row?.n ?? 0;
      bytes = row?.b ?? 0;
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE versions SET status='ready', chunk_count=?, indexed_at=? WHERE library_id=? AND version=?`,
        ).bind(count, now, lib.id, String(version)),
        env.DB.prepare(
          `INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at)
           VALUES (?, ?, 'ready', ?, ?, NULL, ?)`,
        ).bind(lib.id, String(version), count, bytes ?? 0, now),
      ]);
    }
  }

  await purgeCache(ctx);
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
          name: "editio",
          description: "Version-aware documentation API for AI agents (D1 FTS5)",
          endpoints: [
            "/v1/search?libraryName=",
            "/v1/libraries?q=",
            "/v1/versions?libraryId=",
            "/v1/docs?libraryId=&query=&version=&lang=&limit=",
            "/v1/section?libraryId=&key=",
            "/v1/stats",
          ],
        });
      }

      if (req.method === "POST" && url.pathname === "/v1/admin/ingest") {
        return await handleIngest(req, env, ctx);
      }

      if (req.method === "POST" && url.pathname === "/v1/admin/maintenance") {
        return await handleMaintenance(req, env, ctx);
      }

      if (req.method === "POST" && url.pathname === "/v1/admin/purge") {
        return await handlePurge(req, env, ctx);
      }

      if (req.method !== "GET") return err("method not allowed", 405, "method_not_allowed");

      if (url.pathname === "/v1/search") return await handleSearch(url, env);
      if (url.pathname === "/v1/versions") return await handleVersions(url, env);
      if (url.pathname === "/v1/section") return await handleSection(url, env);

      if (url.pathname === "/v1/libraries") return await handleLibraries(url, env);
      if (url.pathname === "/v1/stats") return await handleStats(env);
      if (url.pathname === "/v1/docs") return await handleDocs(url, env);

      return err("not found", 404, "not_found");
    } catch (e: any) {
      console.error("request failed", e?.message ?? e);
      return err("internal error", 500, "internal_error");
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      runMaintenance(env)
        .then(() => purgeCache(ctx))
        .catch((e: any) => console.error("maintenance failed", e?.message ?? e)),
    );
  },
};
