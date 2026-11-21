/** Documentation parsing: heading-based sectioning, fence-safe. */

const FENCE = /^\s*(```|~~~)/;
const MD_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const ADOC_HEADING = /^(={1,6})\s+(.+?)\s*$/;
const POD_HEADING = /^=head(\d)\s+(.+?)\s*$/;
const RST_UNDERLINE = /^([=\-~^"'#*+`:.]{3,})\s*$/;

const LANG_ALIASES = {
  typescript: "ts",
  javascript: "js",
  jsx: "js",
  tsx: "ts",
  python: "py",
  golang: "go",
  "c#": "cs",
  csharp: "cs",
  "c++": "cpp",
  shell: "bash",
  sh: "bash",
  zsh: "bash",
  console: "bash",
  yml: "yaml",
  rb: "ruby",
  rs: "rust",
  kt: "kotlin",
  ps1: "powershell",
  pwsh: "powershell",
};

const MAX_CONTENT = 12000;

function stripFrontmatter(text) {
  if (text.startsWith("---\n")) {
    const end = text.indexOf("\n---", 4);
    if (end !== -1) return text.slice(text.indexOf("\n", end + 4) + 1);
  }
  return text;
}

function clean(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((l) => !/^\s*(import\s|export\s+\{|export\s+default\s)/.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function slugify(s) {
  return String(s)
    .toLowerCase()
    .trim()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function normLang(info) {
  if (!info) return null;
  const l = info.trim().split(/[\s,{]/)[0].toLowerCase().replace(/^language-/, "");
  if (!l) return null;
  return LANG_ALIASES[l] ?? l.slice(0, 12);
}

function dominantLang(body) {
  const counts = new Map();
  let inFence = false;
  let fenceLang = null;
  for (const line of body.split("\n")) {
    if (FENCE.test(line)) {
      if (!inFence) {
        inFence = true;
        fenceLang = normLang(line.trim().replace(/^(```|~~~)/, ""));
        if (fenceLang) counts.set(fenceLang, (counts.get(fenceLang) ?? 0) + 1);
      } else {
        inFence = false;
      }
    }
  }
  if (!counts.size) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/** Split markdown into {level,title,body} sections, never breaking a fence. */
function markdownSections(text) {
  const lines = text.split("\n");
  const heads = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = MD_HEADING.exec(line);
    if (m) heads.push({ idx: i, level: m[1].length, title: m[2].trim() });
  }

  return sliceSections(lines, heads, (h) => h.title);
}

function rstSections(text) {
  const lines = text.split("\n");
  const heads = [];
  let inFence = false;
  const seen = new Map();

  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const u = RST_UNDERLINE.exec(lines[i + 1]);
    if (u && line.trim() && line.trim().length <= 120 && !RST_UNDERLINE.test(line)) {
      if (lines[i + 1].trim().length >= Math.min(3, line.trim().length)) {
        const ch = u[1][0];
        if (!seen.has(ch)) seen.set(ch, seen.size + 1);
        heads.push({ idx: i, level: seen.get(ch), title: line.trim(), underline: i + 1 });
        i++;
      }
    }
  }
  // drop the underline lines from bodies
  const cleanLines = lines.slice();
  for (const h of heads) cleanLines[h.underline] = "";
  return sliceSections(cleanLines, heads, (h) => h.title);
}

function adocSections(text) {
  const lines = text.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ADOC_HEADING.exec(lines[i]);
    if (m) heads.push({ idx: i, level: m[1].length, title: m[2].trim() });
  }
  return sliceSections(lines, heads, (h) => h.title);
}

function podSections(text) {
  const lines = text.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const m = POD_HEADING.exec(lines[i]);
    if (m) heads.push({ idx: i, level: Number(m[1]), title: m[2].trim() });
  }
  return sliceSections(lines, heads, (h) => h.title);
}

function sliceSections(lines, heads, titleOf) {
  if (!heads.length) return [];
  const out = [];
  const stack = [];

  for (let i = 0; i < heads.length; i++) {
    const head = heads[i];
    const end = i + 1 < heads.length ? heads[i + 1].idx : lines.length;
    while (stack.length && stack.at(-1).level >= head.level) stack.pop();
    const path = [...stack.map((s) => s.title), titleOf(head)];
    stack.push({ level: head.level, title: titleOf(head) });
    const body = lines.slice(head.idx + 1, end).join("\n").trim();
    out.push({ title: titleOf(head), level: head.level, path, body });
  }
  return out;
}

function fallbackSections(text) {
  const para = text.split(/\n{2,}/);
  const out = [];
  let buf = "";
  let n = 0;
  for (const p of para) {
    if (buf.length + p.length > 4000 && buf.length > 200) {
      out.push({ title: `part ${++n}`, level: 1, path: [`part ${n}`], body: buf });
      buf = "";
    }
    buf += (buf ? "\n\n" : "") + p;
  }
  if (buf.trim()) out.push({ title: "overview", level: 1, path: ["overview"], body: buf });
  return out;
}

/* ---- GNU Texinfo ---- */
const TEXI_HEADING = /^@(chapter|section|subsection|subsubsection|unnumbered|unnumberedsec|appendix)\s+(.+?)\s*$/;
const TEXI_LEVEL = { chapter: 1, unnumbered: 1, appendix: 1, section: 2, unnumberedsec: 2, subsection: 3, subsubsection: 4 };

function texiSections(text) {
  const lines = text.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const m = TEXI_HEADING.exec(lines[i]);
    if (m) heads.push({ idx: i, level: TEXI_LEVEL[m[1]] ?? 3, title: m[2].replace(/[{}@]/g, "").trim() });
  }
  return sliceSections(lines, heads, (h) => h.title).map((s) => ({
    ...s,
    body: s.body.replace(/^@(c|comment|ignore)\b.*$/gm, "").replace(/@[a-z]+\{([^}]*)\}/g, "$1"),
  }));
}

/* ---- RDoc ---- */
function rdocSections(text) {
  const lines = text.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(={1,6})\s+(.+?)\s*$/.exec(lines[i]);
    if (m) heads.push({ idx: i, level: m[1].length, title: m[2].trim() });
  }
  return sliceSections(lines, heads, (h) => h.title);
}

/* ---- DocBook (XML / SGML): title + sect bodies ---- */
function docbookSections(text) {
  const body = text
    .replace(/<\?xml[\s\S]*?\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/g, "");

  const out = [];
  const blockRe = /<(sect[1-5]|section|chapter|refentry|refsect[1-3])\b[^>]*>([\s\S]*?)<\/\1>/g;
  let m;
  const stack = [];
  while ((m = blockRe.exec(body))) {
    const inner = m[2];
    const tm = /<title[^>]*>([\s\S]*?)<\/title>/.exec(inner);
    if (!tm) continue;
    const title = stripXml(tm[1]);
    if (!title) continue;
    const level = m[1].startsWith("sect") ? Number(m[1].slice(4)) : 1;
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    const path = [...stack.map((s) => s.title), title];
    stack.push({ level, title });
    const prose = stripXml(inner.replace(/<title[^>]*>[\s\S]*?<\/title>/, ""));
    if (prose.length >= 40) out.push({ title, level, path, body: prose });
  }

  if (!out.length) {
    const prose = stripXml(body);
    if (prose.length >= 40) out.push({ title: "overview", level: 1, path: ["overview"], body: prose.slice(0, 12000) });
  }
  return out;
}

function stripXml(s) {
  return s
    .replace(/<(programlisting|screen|literallayout)[^>]*>([\s\S]*?)<\/\1>/g, (_, _t, code) => `\n\`\`\`\n${code}\n\`\`\`\n`)
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ---- NASM documentation (.src, \C/\H/\S/\SS macros) ---- */
const NASM_HEADING = /^\\(C|A|H|S|SS|SSS)\{([^{}]*)\}(?:\s+(.*))?\s*$/;
const NASM_LEVEL = { C: 1, A: 1, H: 2, S: 3, SS: 4, SSS: 5 };

function nasmSections(text) {
  const lines = text.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const m = NASM_HEADING.exec(lines[i]);
    if (!m) continue;
    const raw = (m[3] ?? "").trim() || m[2];
    heads.push({ idx: i, level: NASM_LEVEL[m[1]] ?? 3, title: nasmClean(raw) });
  }
  return sliceSections(lines, heads, (h) => h.title).map((s) => ({ ...s, body: nasmClean(s.body) }));
}

function nasmClean(s) {
  return s
    .replace(/^\\(?:[#M]|&).*$/gm, "")
    .replace(/\\\{/g, "\u0001")
    .replace(/\\\}/g, "\u0002")
    .replace(/((?:\\[a-zA-Z]+\*?)+)\{([^{}]*)\}/g, (_m, macros, inner) =>
      /\\c\*?/.test(macros) ? "`" + inner + "`" : inner,
    )
    .replace(/\\n/g, "\n")
    .replace(/\\\\(.)/g, "$1")
    .replace(/\u0001/g, "{")
    .replace(/\u0002/g, "}")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function pickParser(relPath, text) {
  const p = relPath.toLowerCase();
  if (p.endsWith(".rst") || p.endsWith(".txt")) return rstSections;
  if (p.endsWith(".adoc") || p.endsWith(".asciidoc")) return adocSections;
  if (p.endsWith(".pod")) return podSections;
  if (p.endsWith(".texi") || p.endsWith(".texinfo") || p.endsWith(".txi")) return texiSections;
  if (p.endsWith(".rdoc")) return rdocSections;
  if (p.endsWith(".xml") || p.endsWith(".sgml") || p.endsWith(".dbk")) return docbookSections;
  if (p.endsWith(".md") || p.endsWith(".mdx") || p.endsWith(".markdown")) return markdownSections;
  if (p.endsWith(".src") && /^\\(C|H|S|SS|A)\{/m.test(text)) return nasmSections;
  // content sniff
  if (text.startsWith("<?xml") || /<(sect[1-5]|chapter)\b/.test(text.slice(0, 4000))) return docbookSections;
  if (/^@chapter\s/m.test(text)) return texiSections;
  if (/^\\(C|H)\{/m.test(text)) return nasmSections;
  if (/^={2,}\s+\S/m.test(text) && /\n=+\s*$/m.test(text)) return adocSections;
  return markdownSections;
}

/**
 * @returns {Array<{title,heading_path,page,anchor,lang,kind,content,source_url,key}>}
 */
export function parseDocument({ text, relPath, docsPath, repo, libraryId, version, urlTemplate, defaultLang }) {
  const raw = stripFrontmatter(text);
  const parser = pickParser(relPath, raw);
  let sections = parser(raw);
  if (!sections.length) {
    sections = fallbackSections(raw);
  }

  const page = relPath
    .replace(/^\/+/, "")
    .replace(new RegExp(`^${escapeRegex(docsPath.replace(/^\/+|\/+$/g, ""))}/?`), "")
    .replace(/\.(mdx?|markdown|rst|txt|adoc|asciidoc|pod|src|texi|texinfo|txi|rdoc|xml|sgml|dbk)$/i, "");

  const sourceUrl = urlTemplate
    ? urlTemplate.replaceAll("{page}", page)
    : `https://github.com/${repo}/blob/HEAD/${relPath}`;

  const out = [];
  for (const s of sections) {
    const body = clean(s.body);
    if (body.length < 40) continue;
    const lang = dominantLang(body) ?? defaultLang ?? null;
    const fenced = body.split(FENCE).length - 1;
    const kind = fenced >= 2 && body.length < 4000 ? "code" : "prose";
    const anchor = slugify(s.title);
    out.push({
      key: `${libraryId}@${version}:${page}#${anchor || "section"}`,
      title: s.title.slice(0, 200),
      heading_path: s.path.join(" › ").slice(0, 400),
      page,
      anchor,
      lang,
      kind,
      source_url: sourceUrl,
      content: body.slice(0, MAX_CONTENT),
    });
  }
  return out;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
