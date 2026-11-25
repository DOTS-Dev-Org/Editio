/** Apple DocC JSON crawler (developer.apple.com/tutorials/data). */

const UA = { "user-agent": "editio-ingest/1.0 (+https://github.com/DOTS-Dev-Org/editio)" };

async function getJson(url, timeoutMs = 30000) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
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
  concurrency = 6,
  seeds = [],
}) {
  const index = await getJson(indexUrl);
  const queue = [];
  const seen = new Set();
  const meta = new Map();

  function pushRef(ref) {
    if (!ref?.url) return;
    const url = String(ref.url).split("#")[0];
    if (!url.startsWith(root)) return;
    if (seen.has(url)) return;
    seen.add(url);
    meta.set(url, { title: ref.title ?? url, role: ref.role, kind: ref.kind });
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
    pushRef({ url, title: typeof seed === "string" ? url.split("/").pop() : seed.title });
  }

  pushTopicSections(index);
  // A few valuable pages (e.g. articles) are only in the references map.
  for (const ref of Object.values(index.references ?? {})) {
    if (ref?.url && (ref.role === "article" || ref.kind === "article")) pushRef(ref);
  }

  const pages = [];
  let cursor = 0;
  while (cursor < queue.length && pages.length < maxFiles) {
    const batch = queue.slice(cursor, cursor + concurrency);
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
      pages.push({ url: item.url, json: item.json, meta: meta.get(item.url) });
      pushTopicSections(item.json);
      if (pages.length >= maxFiles) break;
    }
  }

  return pages;
}
