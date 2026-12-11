#!/usr/bin/env node
/**
 * check-format.mjs — every served section must be readable markdown:
 * balanced code fences, no raw RST roles/directives, no MDX wrapper tags.
 *
 *   node scripts/check-format.mjs [--n 6] [--api URL]
 */
const argv = process.argv.slice(2);
const argOf = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};
// Default API = local `cd worker && npx wrangler dev` (remote D1 binding): the
// Worker has no public URL any more, so these dev checks run against a local dev server.
const API = argOf("api", process.env.EDITIO_API || "http://localhost:8787");
const PER = Number(argOf("n", 6));

const QUERIES = {
  "/python/cpython": ["asyncio create_task", "pathlib Path", "list comprehension"],
  "/django/django": ["queryset filter", "model field", "middleware"],
  "/pallets/flask": ["route decorator", "request context"],
  "/rails/rails": ["has_many association", "before_action"],
  "/postgres/postgres": ["CREATE INDEX", "SELECT JOIN"],
  "/perl/perl5": ["subroutine", "regular expression"],
  "/php/doc-en": ["array_map", "class constructor"],
  "/reactjs/react.dev": ["useActionState", "useEffect cleanup"],
  "/vercel/next.js": ["proxy matcher", "generateStaticParams"],
  "/vuejs/docs": ["defineProps", "watchEffect"],
  "/nodejs/node": ["fs readFile", "worker_threads"],
  "/fastapi/fastapi": ["Depends", "BackgroundTasks"],
};

/** Drop fenced code so checks only see prose. */
function proseOnly(md) {
  const out = [];
  let inFence = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join("\n");
}

const RST_ROLE = /:[a-z][\w.+-]*:`[^`]*`/;
const RST_DIR = /^\s*\.\. [\w-]+::/m;
const MDX_TAG = /^\s*<\/?[A-Z][A-Za-z0-9]*>\s*$/m;

const problems = [];
let checked = 0;

for (const [lib, queries] of Object.entries(QUERIES)) {
  for (const q of queries) {
    const url = new URL(API + "/v1/docs");
    url.searchParams.set("libraryId", lib);
    url.searchParams.set("query", q);
    url.searchParams.set("limit", String(PER));
    url.searchParams.set("_cb", String(Date.now()));
    let body;
    try {
      body = await (await fetch(url)).json();
    } catch (e) {
      problems.push(`${lib} ${q}: fetch failed ${e.message}`);
      continue;
    }
    for (const s of body.sections ?? []) {
      checked++;
      const c = s.content ?? "";
      const prose = proseOnly(c);
      const fences = (c.match(/^```/gm) ?? []).length;
      if (fences % 2 !== 0) problems.push(`${lib} "${q}" fence-unbalanced(title="${s.title}") ${fences}`);
      const role = RST_ROLE.exec(prose);
      if (role) problems.push(`${lib} "${q}" rst-role(${role[0].slice(0, 30)}) in "${s.title}"`);
      if (RST_DIR.test(prose)) problems.push(`${lib} "${q}" rst-directive in "${s.title}"`);
      if (MDX_TAG.test(prose)) problems.push(`${lib} "${q}" mdx-tag in "${s.title}"`);
      if (/\{\/\*|\{#[\w-]+\}/.test(s.title ?? "")) problems.push(`${lib} "${q}" dirty-title "${s.title}"`);
    }
    if (body.quality === undefined) problems.push(`${lib} "${q}" missing quality field`);
  }
}

console.log(`checked ${checked} sections across ${Object.keys(QUERIES).length} libraries`);
if (problems.length) {
  console.log(`\n${problems.length} problems:`);
  for (const p of problems.slice(0, 40)) console.log("  " + p);
  process.exitCode = 1;
} else {
  console.log("all sections are clean markdown");
}
