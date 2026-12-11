#!/usr/bin/env node
/**
 * Retrieval eval: checks that an expected section title/page shows up in top-K.
 *   node ingest/src/eval.mjs [--k 3] [--api URL]
 */
const K = Number(getArg("k", 5));
// Default API = local `cd worker && npx wrangler dev` (remote D1 binding): the
// Worker has no public URL any more, so these dev checks run against a local dev server.
const API = (getArg("api", process.env.EDITIO_API ?? "http://localhost:8787")).replace(/\/+$/, "");

const CASES = [
  { lib: "/vercel/next.js", q: "proxy middleware request headers", expect: /proxy/i },
  { lib: "/vercel/next.js", q: "server actions revalidate cache", expect: /revalidat|invalidat|server action/i },
  { lib: "/reactjs/react.dev", q: "useEffect cleanup function", expect: /useeffect|cleanup/i },
  { lib: "/reactjs/react.dev", q: "context provider value", expect: /context|provider/i },
  { lib: "/microsoft/TypeScript-Website", q: "generic constraints extends", expect: /generic|constraint/i },
  { lib: "/microsoft/TypeScript-Website", q: "using declarations dispose", expect: /using|dispose|explicit resource/i },
  { lib: "/nodejs/node", q: "fs promises read file", expect: /fs|file system|readfile/i },
  { lib: "/nodejs/node", q: "worker threads message port", expect: /worker|thread/i },
  { lib: "/python/cpython", q: "pathlib read text file", expect: /pathlib/i },
  { lib: "/python/cpython", q: "asyncio create task", expect: /asyncio|task/i },
  { lib: "/django/django", q: "model field null blank", expect: /field|null|blank/i },
  { lib: "/django/django", q: "queryset filter lookup", expect: /queryset|filter|lookup/i },
  { lib: "/rust-lang/book", q: "ownership and borrowing", expect: /own|borrow|reference/i },
  { lib: "/rust-lang/book", q: "error handling result option", expect: /error|result|option/i },
  { lib: "/golang/website", q: "http server handler", expect: /http|server|handler|web service/i },
  { lib: "/spring-projects/spring-boot", q: "rest controller get mapping", expect: /restcontroller|controller|mapping|spring-mvc|servlet/i },
  { lib: "/vuejs/docs", q: "composition api ref reactive", expect: /composition|reactiv|ref/i },
  { lib: "/fastapi/fastapi", q: "dependency injection", expect: /dependenc/i },
  { lib: "/dotnet/docs", q: "async await task", expect: /async|await|task/i },
  { lib: "/laravel/docs", q: "eloquent relationship has many", expect: /eloquent|relationship|hasmany|has many/i },
  { lib: "/netwide-assembler/nasm", q: "db declare initialized data section", expect: /initialized data|pseudo|data/i },
];

function getArg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? dflt : process.argv[i + 1];
}

async function run() {
  let hit1 = 0;
  let hitK = 0;
  const rows = [];

  for (const c of CASES) {
    const url = new URL(`${API}/v1/docs`);
    url.searchParams.set("libraryId", c.lib);
    url.searchParams.set("query", c.q);
    url.searchParams.set("limit", String(K));
    let sections = [];
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      const body = await res.json();
      sections = body.sections ?? [];
    } catch (e) {
      rows.push({ ...c, top1: `ERR ${e.message.slice(0, 40)}`, at: -1 });
      continue;
    }
    const at = sections.findIndex((s) => c.expect.test(`${s.title} ${s.path} ${s.heading_path}`));
    if (at === 0) hit1++;
    if (at >= 0) hitK++;
    rows.push({ ...c, top1: sections[0]?.title ?? "-", at });
  }

  const w = 40;
  console.log(`eval: ${CASES.length} queries, top-${K} relevance\n`);
  for (const r of rows) {
    const mark = r.at === 0 ? "PASS" : r.at > 0 ? ` ok@${r.at + 1}` : "MISS";
    console.log(`${mark.padEnd(7)} ${r.lib.padEnd(34)} ${r.q.slice(0, 34).padEnd(35)} ${String(r.top1).slice(0, w)}`);
  }
  console.log(`\ntop-1: ${hit1}/${CASES.length} (${((hit1 / CASES.length) * 100).toFixed(0)}%)`);
  console.log(`top-${K}: ${hitK}/${CASES.length} (${((hitK / CASES.length) * 100).toFixed(0)}%)`);
}

run();
