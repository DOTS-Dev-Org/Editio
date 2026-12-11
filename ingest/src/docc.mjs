/** Apple DocC JSON crawler (developer.apple.com/tutorials/data). */

const UA = { "user-agent": "editio-ingest/1.0 (+https://github.com/DOTS-Dev-Org/editio)" };

const MAX_JSON_BYTES = 16 * 1024 * 1024;

async function getJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  if (!res.body) return res.json();
  // Cap bytes while streaming: res.json() would buffer an unbounded body.
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_JSON_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`${url} -> body exceeds ${MAX_JSON_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Walk DocC topic sections breadth-first and fetch page JSON.
 * The index only lists top-level collections; child symbols live in each page's topicSections.
 */
export async function collectDoccPages({
  indexUrl,
  baseUrl,
  root,
  maxFiles = 150,
  seeds = [],
}) {
  const index = await getJson(indexUrl);
  const queue = [];
  const seen = new Set();

  function pushRef(ref) {
    if (!ref?.url) return;
    const url = String(ref.url).split("#")[0];
    if (!url.startsWith(root)) return;
    if (seen.has(url)) return;
    // Bound the BFS frontier: only maxFiles pages are ever fetched, so a
    // crawl graph referencing unbounded unique URLs must not grow `seen`.
    if (seen.size >= maxFiles * 10) return;
    seen.add(url);
    queue.push(url);
  }

  function pushTopicSections(page) {
    for (const section of page.topicSections ?? []) {
      for (const id of section.identifiers ?? []) {
        pushRef(page.references?.[id]);
      }
    }
    for (const section of page.relationshipsSections ?? []) {
      for (const id of section.identifiers ?? []) {
        pushRef(page.references?.[id]);
      }
    }
  }

  // Core symbols first: DocC's breadth-first topic graph puts Text/Button/VStack
  // many levels below the collection pages, so a plain BFS never reaches them.
  for (const seed of seeds) {
    const url = typeof seed === "string" ? seed : seed?.url;
    if (!url) continue;
    pushRef({ url });
  }

  pushTopicSections(index);
  // A few valuable pages (e.g. articles) are only in the references map.
  for (const ref of Object.values(index.references ?? {})) {
    if (ref?.url && (ref.role === "article" || ref.kind === "article")) pushRef(ref);
  }

  const pages = [];
  let cursor = 0;
  while (cursor < queue.length && pages.length < maxFiles) {
    const batch = queue.slice(cursor, cursor + 6);
    cursor += batch.length;
    const fetched = await Promise.all(
      batch.map(async (url) => {
        try {
          const json = await getJson(`${baseUrl}${url}.json`);
          return { url, json };
        } catch {
          return null;
        }
      }),
    );
    for (const item of fetched) {
      if (!item) continue;
      pages.push({ url: item.url, json: item.json });
      pushTopicSections(item.json);
      if (pages.length >= maxFiles) break;
    }
  }

  return pages;
}
