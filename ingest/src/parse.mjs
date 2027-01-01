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
// ponytail: generous per-document chunk cap (legit docs files stay far
// below); bounds heading-density amplification before run.mjs accumulates.
const MAX_SECTIONS_PER_DOC = 5000;

function stripFrontmatter(text) {
  if (text.startsWith("---\n")) {
    const end = text.indexOf("\n---", 4);
    if (end !== -1) return text.slice(text.indexOf("\n", end + 4) + 1);
  }
  return text;
}

// Stored chunk content is served as JSON/packs and may be rendered as HTML
// downstream: escape tag-openers in prose (fenced code stays raw — markdown
// renderers escape code fences). Covers every non-HTML parser + entity-
// decoded markup from the HTML/DocBook paths, whose bodies also pass here.
function escapeRawHtml(text) {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : line.replace(/<(?=[a-zA-Z/!?])/g, "&lt;");
    })
    .join("\n");
}

function cleanTextField(s) {
  return String(s ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/</g, "&lt;")
    .replace(/\s+/g, " ")
    .trim();
}

function clean(text) {
  return escapeRawHtml(
    stripDelimited(text, "<!--", "-->")
      .split("\n")
      .filter((l) => !/^\s*(import\s|export\s+\{|export\s+default\s)/.test(l))
      .join("\n"),
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function slugify(s) {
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

  return sliceSections(lines, heads);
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
  return sliceSections(cleanLines, heads);
}

function adocSections(text) {
  const lines = text.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ADOC_HEADING.exec(lines[i]);
    if (m) heads.push({ idx: i, level: m[1].length, title: m[2].trim() });
  }
  return sliceSections(lines, heads);
}

function podSections(text) {
  const lines = text.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const m = POD_HEADING.exec(lines[i]);
    if (m) heads.push({ idx: i, level: Number(m[1]), title: m[2].trim() });
  }
  return sliceSections(lines, heads);
}

function sliceSections(lines, heads) {
  if (!heads.length) return [];
  const out = [];
  const stack = [];

  for (let i = 0; i < heads.length; i++) {
    const head = heads[i];
    const end = i + 1 < heads.length ? heads[i + 1].idx : lines.length;
    while (stack.length && stack.at(-1).level >= head.level) stack.pop();
    const path = [...stack.map((s) => s.title), head.title];
    stack.push({ level: head.level, title: head.title });
    const body = lines.slice(head.idx + 1, end).join("\n").trim();
    out.push({ title: head.title, level: head.level, path, body });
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

/* ---- Apple DocC JSON ---- */
function doccInline(nodes, refs) {
  if (!Array.isArray(nodes)) return "";
  return nodes
    .map((n) => {
      switch (n?.type) {
        case "text":
          return n.text ?? "";
        case "codeVoice":
          return "`" + (n.code ?? "") + "`";
        case "reference":
          return refs?.[n.identifier]?.title ?? n.identifier ?? "";
        case "emphasis":
          return "*" + doccInline(n.inlineContent, refs) + "*";
        case "strong":
          return "**" + doccInline(n.inlineContent, refs) + "**";
        case "link":
          return `[${n.title ?? n.destination ?? ""}](${n.destination ?? ""})`;
        case "image":
          return n.alt ?? "";
        case "inlineHead":
          return "**" + doccInline(n.inlineContent, refs) + "**";
        case "newTerm":
          return n.title ?? doccInline(n.inlineContent, refs);
        default:
          return doccInline(n?.inlineContent ?? n?.content ?? [], refs);
      }
    })
    .join("");
}

function doccBlocks(nodes, refs) {
  if (!Array.isArray(nodes)) return "";
  return nodes
    .map((n) => doccBlock(n, refs))
    .filter(Boolean)
    .join("\n\n");
}

function doccBlock(n, refs) {
  switch (n?.type) {
    case "heading":
      return "#".repeat(Math.min(6, Math.max(1, n.level ?? 2))) + " " + (n.text ?? "");
    case "paragraph":
      return doccInline(n.inlineContent, refs);
    case "codeListing":
      return "```" + (n.syntax ?? "") + "\n" + (n.code ?? []).join("\n") + "\n```";
    case "unorderedList":
      return (n.items ?? [])
        .map((it) => "- " + doccBlocks(it.content, refs).replace(/\n/g, "\n  "))
        .join("\n");
    case "orderedList":
      return (n.items ?? [])
        .map((it, i) => `${i + 1}. ` + doccBlocks(it.content, refs).replace(/\n/g, "\n   "))
        .join("\n");
    case "aside":
      return (
        "> **" + (n.style ?? "Note") + ":** " + doccBlocks(n.content, refs).replace(/\n/g, "\n> ")
      );
    case "termList":
      return (n.items ?? [])
        .map(
          (it) =>
            "**" +
            doccInline(it.term?.inlineContent, refs) +
            "** — " +
            doccBlocks(it.definition?.content, refs),
        )
        .join("\n\n");
    case "table":
      return (n.rows ?? [])
        .map((row) =>
          "| " +
          (row.map((cell) => doccBlocks(cell, refs).replace(/\n/g, " ")).join(" | ")) +
          " |",
        )
        .join("\n");
    case "row":
      return (n.columns ?? []).map((c) => doccBlocks(c, refs)).join(" | ");
    case "figure":
      return n.alt ?? "";
    case "links":
      return (n.items ?? [])
        .map((l) => doccInline(l.inlineContent ?? [l], refs))
        .join(" · ");
    default:
      return doccBlocks(n?.content ?? n?.inlineContent ?? [], refs);
  }
}

/** Convert one DocC page JSON object into Markdown for the section parser. */
export function doccPageToMarkdown(page) {
  const refs = page?.references ?? {};
  const out = [];
  const title = page?.metadata?.title;
  if (title) out.push("# " + title);
  const abstract = doccInline(page?.abstract, refs);
  if (abstract) out.push(abstract);

  for (const section of page?.primaryContentSections ?? []) {
    if (section.kind === "declarations") {
      for (const d of section.declarations ?? []) {
        const code = (d.tokens ?? []).map((t) => t.text ?? "").join("");
        if (!code.trim()) continue;
        out.push("```" + (d.languages?.[0] ?? "swift") + "\n" + code + "\n```");
      }
    } else if (section.kind === "content") {
      out.push(doccBlocks(section.content, refs));
    } else if (section.kind === "parameters") {
      out.push("## Parameters");
      for (const p of section.parameters ?? []) {
        out.push("### " + (p.name ?? "") + "\n" + doccBlocks(p.content, refs));
      }
    } else if (section.kind === "returns") {
      out.push("## Return Value\n" + doccBlocks(section.content, refs));
    }
  }

  for (const section of page?.sections ?? []) {
    if (section.kind === "content") out.push(doccBlocks(section.content, refs));
  }

  return out.filter(Boolean).join("\n\n");
}

/* ---- HTML (TypeDoc, three.js-style docs) ---- */
function decodeEntities(s) {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    mdash: "—",
    ndash: "–",
    hellip: "…",
    copy: "©",
    reg: "®",
    trade: "™",
    laquo: "«",
    raquo: "»",
    ldquo: "“",
    rdquo: "”",
    lsquo: "‘",
    rsquo: "’",
  };
  const cp = (n) =>
    Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
      ? String.fromCodePoint(n)
      : "\ufffd";
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => cp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => cp(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

// Linear delimited/tag scanners. The lazy regex forms these replace
// (<!--[\s\S]*?-->, <script[\s\S]*?</script>, <pre…>[\s\S]*?</pre>, <hN>…)
// are quadratic on repeated unmatched openers: each failed start rescans
// to end-of-input (measured: 2.8MB of "<!-- " took ~87s). indexOf scans
// keep the same match semantics (first close wins; unmatched tail kept).
function stripDelimited(text, open, close) {
  let out = "";
  let i = 0;
  for (;;) {
    const s = text.indexOf(open, i);
    if (s === -1) return out + text.slice(i);
    const e = text.indexOf(close, s + open.length);
    if (e === -1) return out + text.slice(i);
    out += text.slice(i, s);
    i = e + close.length;
  }
}

function findTagOpen(lower, tag, from) {
  const open = "<" + tag;
  let idx = lower.indexOf(open, from);
  while (idx !== -1) {
    const ch = lower[idx + open.length];
    if (ch === undefined || !/[a-z0-9]/.test(ch)) return idx;
    idx = lower.indexOf(open, idx + 1);
  }
  return -1;
}

function findTagBlock(text, lower, tag, from) {
  const start = findTagOpen(lower, tag, from);
  if (start === -1) return null;
  const gt = text.indexOf(">", start + tag.length + 1);
  if (gt === -1) return null;
  const closeStart = lower.indexOf("</" + tag, gt + 1);
  if (closeStart === -1) return null;
  const closeEnd = text.indexOf(">", closeStart + tag.length + 2);
  if (closeEnd === -1) return null;
  return { start, gt, closeStart, closeEnd };
}

function stripTagBlocks(text, tag) {
  const lower = text.toLowerCase();
  let out = "";
  let i = 0;
  for (;;) {
    const b = findTagBlock(text, lower, tag, i);
    if (!b) return out + text.slice(i);
    out += text.slice(i, b.start);
    i = b.closeEnd + 1;
  }
}

function stripAnyTags(text, repl = " ") {
  let out = "";
  let i = 0;
  for (;;) {
    const s = text.indexOf("<", i);
    if (s === -1) return out + text.slice(i);
    const e = text.indexOf(">", s + 1);
    if (e === -1) return out + text.slice(i);
    out += text.slice(i, s) + repl;
    i = e + 1;
  }
}

function htmlToMarkdown(html) {
  let s = html;
  for (const tag of ["script", "style", "button"]) s = stripTagBlocks(s, tag);
  s = stripDelimited(s, "<!--", "-->");

  {
    const lower = s.toLowerCase();
    let out = "";
    let i = 0;
    for (;;) {
      const b = findTagBlock(s, lower, "pre", i);
      if (!b) {
        out += s.slice(i);
        break;
      }
      const openTag = s.slice(b.start, b.gt + 1);
      const lang = /class=["'][^"']*language-([\w+-]+)/i.exec(openTag)?.[1] ?? "";
      const block = s.slice(b.gt + 1, b.closeStart);
      const code = decodeEntities(stripAnyTags(block.replace(/<br\s*\/?>/gi, "\n"), ""));
      out += s.slice(i, b.start) + `\n\n\`\`\`${lang}\n${code.replace(/\n+$/, "")}\n\`\`\`\n\n`;
      i = b.closeEnd + 1;
    }
    s = out;
  }

  {
    const lower = s.toLowerCase();
    let out = "";
    let i = 0;
    for (;;) {
      let idx = lower.indexOf("<h", i);
      let level = 0;
      while (idx !== -1) {
        const d = lower[idx + 2];
        const after = lower[idx + 3];
        if (d >= "1" && d <= "6" && (after === undefined || !/[a-z0-9]/.test(after))) {
          level = Number(d);
          break;
        }
        idx = lower.indexOf("<h", idx + 1);
      }
      if (idx === -1) {
        out += s.slice(i);
        break;
      }
      const gt = s.indexOf(">", idx + 3);
      const closeStart = gt === -1 ? -1 : lower.indexOf(`</h${level}`, gt + 1);
      const closeEnd = closeStart === -1 ? -1 : s.indexOf(">", closeStart + 4);
      if (closeEnd === -1) {
        out += s.slice(i);
        break;
      }
      const inner = s.slice(gt + 1, closeStart);
      // pkg.go.dev appends a ¶ permalink, docs.rs a § marker / "Copy item path"
      // button label; none of it is part of the heading text.
      const title = decodeEntities(stripAnyTags(inner, " "))
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^§\s*/, "")
        .replace(/\s*¶\s*$/, "")
        .replace(/\s+Copy item path$/, "");
      out += s.slice(i, idx) + `\n\n${"#".repeat(level)} ${title}\n\n`;
      i = closeEnd + 1;
    }
    s = out;
  }

  s = s.replace(/<li\b[^>]*>/gi, "\n- ").replace(/<\/(li|p|div|section|article|tr|table|ul|ol|dd|dt)>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = stripAnyTags(s, " ");
  // Line-wise trailing-space trim via trimEnd: trailing-space regexes are
  // quadratic on giant spaces-only runs (each start rescans the run).
  s = decodeEntities(s)
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s;
}

function htmlSections(text) {
  return markdownSections(htmlToMarkdown(text));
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
  return sliceSections(lines, heads).map((s) => ({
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
  return sliceSections(lines, heads);
}

/* ---- DocBook (XML / SGML): title + sect bodies ---- */
function docbookSections(text) {
  const body = stripDelimited(stripDelimited(stripDelimited(text, "<?xml", "?>"), "<!--", "-->"), "<!DOCTYPE", ">");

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
  // Linear programlisting/screen scan (lazy-regex form was quadratic on
  // unmatched openers); code content gets the same tag strip the old
  // global replace applied after fence insertion.
  let stripped = "";
  {
    const lower = s.toLowerCase();
    let out = "";
    let i = 0;
    for (;;) {
      let best = null;
      for (const tag of ["programlisting", "screen", "literallayout"]) {
        const b = findTagBlock(s, lower, tag, i);
        if (b && (!best || b.start < best.start)) best = b;
      }
      if (!best) {
        out += stripAnyTags(s.slice(i), " ");
        break;
      }
      const code = stripAnyTags(s.slice(best.gt + 1, best.closeStart), " ");
      out += stripAnyTags(s.slice(i, best.start), " ") + `\n\`\`\`\n${code}\n\`\`\`\n`;
      i = best.closeEnd + 1;
    }
    stripped = out;
  }
  return stripped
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
  return sliceSections(lines, heads).map((s) => ({ ...s, body: nasmClean(s.body) }));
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
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function pickParser(relPath, text) {
  const p = relPath.toLowerCase();
  if (p.endsWith(".html") || p.endsWith(".htm")) return htmlSections;
  if (p.endsWith(".txt")) return /^#{1,6}\s/m.test(text) ? markdownSections : rstSections;
  if (p.endsWith(".rst")) return rstSections;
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
export function parseDocument({ text, relPath, docsPath, repo, libraryId, version, urlTemplate }) {
  const raw = stripFrontmatter(text);
  const parser = pickParser(relPath, raw);
  let sections = parser(raw);
  if (!sections.length) {
    sections = fallbackSections(raw);
  }

  const page = relPath
    .replace(/^\/+/, "")
    .replace(new RegExp(`^${escapeRegex(docsPath.replace(/^\/+|\/+$/g, ""))}/?`), "")
    .replace(/\.(mdx?|markdown|rst|txt|adoc|asciidoc|pod|src|texi|texinfo|txi|rdoc|xml|sgml|dbk|html?)$/i, "");

  const sourceUrl = urlTemplate
    ? urlTemplate.replaceAll("{page}", page)
    : `https://github.com/${repo}/blob/HEAD/${relPath}`;

  const out = [];
  const used = new Set();
  for (const s of sections) {
    if (out.length >= MAX_SECTIONS_PER_DOC) break;
    const body = clean(s.body);
    if (body.length < 40) continue;
    const lang = dominantLang(body) ?? null;
    const fenced = body.split(FENCE).length - 1;
    const kind = fenced >= 2 && body.length < 4000 ? "code" : "prose";
    // Repeated headings ("Example", "Usage") on one page would collide on
    // (page, anchor) and the admin ingest drops duplicate keys. Suffix the
    // second and later anchors so every section keeps its own chunk. Check the
    // suffixed name too: "Usage", "Usage", "Usage 2" would otherwise both end
    // up as `usage-2` (this blocked every Redux Toolkit ingest).
    const base = slugify(s.title);
    let anchor = base;
    for (let n = 2; used.has(anchor || "section"); n++) anchor = `${base || "section"}-${n}`;
    used.add(anchor || "section");
    out.push({
      key: `${libraryId}@${version}:${page}#${anchor || "section"}`,
      title: cleanTextField(s.title).slice(0, 200),
      heading_path: s.path.map(cleanTextField).join(" › ").slice(0, 400),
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
