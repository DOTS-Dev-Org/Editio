#!/usr/bin/env node
/**
 * probe.mjs — measures whether /v1/docs puts the *API reference* section first.
 *
 *   node scripts/probe.mjs [--api URL] [--limit 5] [--verbose]
 *
 * Each case names a library + query and a regex the ideal top section matches.
 * Exit code 1 if top-1 accuracy drops below 80%.
 */
const argv = process.argv.slice(2);
const argOf = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};
// Default API = local `cd worker && npx wrangler dev` (remote D1 binding);
// pass --api http://localhost:8787 for a local wrangler dev (public API yok).
const API = argOf("api", process.env.EDITIO_API || "http://localhost:8787").replace(/\/+$/, "");

const CASES = [
  { lib: "/reactjs/react.dev", q: "useActionState", want: /useActionState\(/i },
  { lib: "/reactjs/react.dev", q: "useOptimistic", want: /useOptimistic\(/i },
  { lib: "/vercel/next.js", q: "proxy file convention export function", want: /proxy/i },
  { lib: "/vercel/next.js", q: "generateStaticParams", want: /generateStaticParams/i },
  { lib: "/nodejs/node", q: "fs readFile", want: /readFile/i },
  { lib: "/python/cpython", q: "asyncio create_task", want: /create_task|creating tasks/i },
  { lib: "/python/cpython", q: "pathlib Path read_text", want: /read_text|Reading and writing/i },
  { lib: "/microsoft/TypeScript-Website", q: "satisfies operator", want: /satisfies/i },
  { lib: "/golang/std", q: "http.HandleFunc", want: /HandleFunc/i },
  { lib: "/docs.rs/tokio", q: "Function spawn", want: /spawn/i },
  { lib: "/fastapi/fastapi", q: "Depends dependency injection", want: /Depends|Dependency/i },
  { lib: "/vuejs/docs", q: "defineProps", want: /defineProps/i },
  { lib: "/sveltejs/svelte", q: "$state rune", want: /\$state|\bstate\b/i },
  { lib: "/django/django", q: "QuerySet filter", want: /filter/i },
  { lib: "/rust-lang/book", q: "Vec push", want: /push|Vec/i },
  { lib: "/expressjs/expressjs.com", q: "app.use middleware", want: /app\.use|middleware/i },
];

const verbose = argv.includes("--verbose");
const limit = Number(argv[argv.indexOf("--limit") + 1]) || 5;

function clean(s) {
  return String(s ?? "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/<\/?[A-Z][A-Za-z0-9]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function docs(lib, q) {
  const url = new URL(API + "/v1/docs");
  url.searchParams.set("libraryId", lib);
  url.searchParams.set("query", q);
  url.searchParams.set("limit", String(limit));
  // bypass the Worker's Cache API entry so a deploy/ingest is visible immediately
  url.searchParams.set("_cb", String(Date.now()));
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${lib}`);
  return res.json();
}

let hit1 = 0;
let hitN = 0;
let failed = 0;

for (const c of CASES) {
  let body;
  try {
    body = await docs(c.lib, c.q);
  } catch (e) {
    failed++;
    console.log(`ERR     ${c.lib.padEnd(32)} ${c.q}  ${e.message}`);
    continue;
  }
  const secs = body.sections ?? [];
  const titles = secs.map((s) => clean(s.title));
  const idx = titles.findIndex((t) => c.want.test(t));
  const rank = idx === -1 ? null : idx + 1;
  if (rank === 1) hit1++;
  if (rank) hitN++;
  const mark = rank === 1 ? "PASS" : rank ? `  #${rank}` : "  --";
  console.log(
    `${mark}    ${c.lib.padEnd(32)} ${c.q.padEnd(36)} ${titles[0]?.slice(0, 60) ?? "(none)"}`,
  );
  if (verbose && rank !== 1) {
    titles.forEach((t, i) => console.log(`         ${i + 1}. ${t.slice(0, 90)}`));
  }
}

const ok = CASES.length - failed;
console.log("");
console.log(`top-1: ${hit1}/${ok} (${Math.round((hit1 / ok) * 100)}%)   top-${limit}: ${hitN}/${ok}`);
if (hit1 / ok < 0.8) process.exitCode = 1;
