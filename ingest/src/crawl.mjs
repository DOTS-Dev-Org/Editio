/**
 * Web-crawl ingest sources whose official docs are rendered HTML, not a
 * git docs tree: Go's standard library (pkg.go.dev/std) and Rust crate API
 * references (docs.rs/rustdoc). Same output as the DocC crawler: pages for
 * parseDocument's HTML parser.
 *
 *   { crawl: { type: "pkggo-std", maxPages: 220 } }
 *   { crawl: { type: "docsrs", crate: "tokio", maxPages: 160, maxDepth: 2 } }
 */
const UA = { "user-agent": "editio-ingest/1.0 (+https://github.com/DOTS-Dev-Org/editio)" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_PAGE_BYTES = 8 * 1024 * 1024;

async function readTextCapped(res, url) {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_PAGE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`${url} -> body exceeds ${MAX_PAGE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchText(url) {
  // pkg.go.dev throttles bursts (429 after ~100 rapid fetches): retry with
  // Retry-After/backoff instead of silently dropping packages.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000), redirect: "follow" });
    if (res.ok) return await readTextCapped(res, url);
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const retryAfter = Number(res.headers.get("retry-after")) * 1000;
      await sleep(Math.min(retryAfter || 2000 * 2 ** attempt, 60000));
      continue;
    }
    throw new Error(`${url} -> HTTP ${res.status}`);
  }
}

function hrefs(html) {
  return [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
}

/** pkg.go.dev/std directory index -> non-internal std package paths. */
export function pkgGoStdPackages(indexHtml) {
  const out = [];
  const seen = new Set();
  for (const raw of hrefs(indexHtml)) {
    const p = raw.split("@")[0].split("?")[0].split("#")[0].replace(/^\//, "").replace(/\/$/, "");
    if (!p || p === "std" || seen.has(p)) continue;
    if (!/^[a-z0-9_.\-/]+$/i.test(p)) continue;
    const segs = p.split("/");
    if (segs.some((s) => !s || s.includes("."))) continue; // domains, static assets, files
    if (["api", "about", "search", "publish", "sitemap", "index"].includes(p)) continue; // site pages, not packages
    if (segs.includes("internal") || segs.includes("vendor") || segs.includes("cmd")) continue;
    if (p.startsWith("v1/") || p.startsWith("static/")) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

export async function collectPkgGoStdPages({ maxPages = 220 } = {}) {
  const index = await fetchText("https://pkg.go.dev/std");
  const pkgs = pkgGoStdPackages(index).slice(0, maxPages);
  const pages = [];
  for (let i = 0; i < pkgs.length; i++) {
    const url = `https://pkg.go.dev/${pkgs[i]}`;
    try {
      const text = await fetchText(url);
      pages.push({ url, relPath: `${pkgs[i]}.html`, text });
    } catch {
      // package moved/renamed upstream: skip, index is best-effort complete
    }
    if ((i + 1) % 50 === 0) console.log(`    crawl pkg.go.dev ${i + 1}/${pkgs.length}`);
    await sleep(200);
  }
  return pages;
}

/**
 * docs.rs rustdoc BFS from the crate root page. Depth 0 = crate page,
 * depth 1 = modules/items it links, depth 2 = items under those modules.
 * Source-view pages (/src/) are code dumps, not docs: excluded.
 */
export async function collectDocsRsPages({ crate, version, target = crate, maxPages = 160, maxDepth = 2 }) {
  const base = `https://docs.rs/${crate}/${version}/${target}/`;
  const prefix = `/${crate}/${version}/${target}/`;
  const seen = new Set();
  const queue = [{ url: base, depth: 0 }];
  const pages = [];
  while (queue.length && pages.length < maxPages) {
    const { url, depth } = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    let text;
    try {
      text = await fetchText(url);
    } catch {
      continue;
    }
    const finalUrl = url;
    const rel = decodeURIComponent(new URL(finalUrl).pathname.slice(prefix.length)) || "index.html";
    pages.push({ url: finalUrl, relPath: rel.endsWith("/") ? `${rel}index.html` : rel, text });
    if ((pages.length % 50) === 0) console.log(`    crawl docs.rs/${crate} ${pages.length}/${maxPages}`);
    if (depth >= maxDepth) continue;
    for (const h of hrefs(text)) {
      let u;
      try {
        u = new URL(h, finalUrl);
      } catch {
        continue;
      }
      if (u.origin !== "https://docs.rs") continue;
      if (!u.pathname.startsWith(prefix)) continue;
      if (u.pathname.includes("/src/") || u.pathname.includes("target-redirect")) continue;
      if (!(u.pathname.endsWith(".html") || u.pathname.endsWith("/"))) continue;
      u.hash = "";
      u.search = "";
      u.pathname = u.pathname.replace(/index\.html$/, ""); // canonical: /x/ == /x/index.html
      const target = u.href;
      if (!seen.has(target) && !queue.some((q) => q.url === target)) queue.push({ url: target, depth: depth + 1 });
    }
    await sleep(80);
  }
  return pages;
}

/** Generic entry used by run.mjs: returns [{url, relPath, text}]. */
export async function collectCrawlPages(crawl, { version } = {}) {
  if (crawl.type === "pkggo-std") {
    return { label: `snapshot-${new Date().toISOString().slice(0, 10)}`, pages: await collectPkgGoStdPages(crawl) };
  }
  if (crawl.type === "docsrs") {
    if (!crawl.crate || !version || version === "latest") {
      throw new Error(`docsrs crawl for ${crawl.crate ?? "?"} needs a pinned crate version (got ${version ?? "none"})`);
    }
    return { label: version, pages: await collectDocsRsPages({ ...crawl, version }) };
  }
  throw new Error(`unknown crawl type: ${crawl.type}`);
}
