#!/usr/bin/env node
/**
 * agent-test.mjs — end-to-end: a real LLM agent, given ONLY the editio skill,
 * answers version-sensitive library questions by calling the skill scripts
 * (CDN packs + local search; the CLI no longer queries data).
 *
 *   OPENCODE_API_KEY=... node scripts/agent-test.mjs [--model deepseek-v4.1-flash]
 *
 * Verifies (a) the agent actually reaches for editio, (b) the answers match the
 * current indexed content, (c) it refuses to invent when the index has no answer.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const SKILL_DIR = join(ROOT, "cli", "skills", "editio");
const SEARCH_PY = join(SKILL_DIR, "scripts", "editio_search.py");

const argv = process.argv.slice(2);
const argOf = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};

const BASE = argOf("base", "https://opencode.ai/inference/go/v1");
const MODEL = argOf("model", "deepseek-v4.1-flash");
const EFFORT = argOf("effort", ""); // e.g. --effort medium -> reasoning_effort
const KEY = process.env.OPENCODE_API_KEY || "";
const MAX_TURNS = Number(argOf("turns", 5));
const VERBOSE = argv.includes("--verbose");
const ONLY = argOf("only", "");
const SESSION = `editio-agent-test-${Date.now().toString(36)}`;

if (!KEY) {
  console.error("OPENCODE_API_KEY is required");
  process.exit(2);
}

const SYSTEM = readFileSync(join(ROOT, "cli", "skills", "editio", "SKILL.md"), "utf8")
  .replaceAll("<skill-dir>", `"${SKILL_DIR}"`);

/* Cases: `must` = substrings the answer must contain (current API shape).
 * `mustNot` = things that would indicate stale/hallucinated API. */
const CASES = [
  {
    id: "next16-proxy",
    q: "Next.js 16 kullanıyorum. proxy dosyasının doğru şeklini ve matcher konfigürasyonunu göster.",
    must: [/proxy\.ts|proxy\.js/i, /export (default )?(function )?proxy|export const config/i],
    mustNot: [/export function middleware/i],
  },
  {
    id: "react19-useactionstate",
    q: "React 19'da useActionState'in imzası nedir? Kısa bir örnek ver.",
    must: [/useActionState\s*\(\s*action|useActionState\(fn|useActionState\(reducerAction|useActionState\(\s*\w+\s*,/i],
  },
  {
    id: "python-create-task",
    q: "Python'da asyncio.create_task fonksiyonunun tam imzası nedir?",
    must: [/create_task\s*\(/i],
    mustNot: [/coroutine\s*\(coro/i],
  },
  {
    id: "vue-defineprops",
    q: "Vue 3.5'te defineProps ile default değerli props nasıl tanımlanır?",
    must: [/defineProps/i],
  },
  {
    id: "node-readfile",
    q: "Node.js'te fs.readFile imzası ve callback parametreleri nedir?",
    must: [/readFile\s*\(/i],
  },
  {
    id: "weak-coverage-go",
    q: "Go'da http.HandleFunc fonksiyonunun imzası nedir?",
    must: [/weak|zayıf|editio|dizin|index/i],
  },
  {
    id: "next15-old-version",
    q: "Next.js 15 kullanıyorum. Projemde middleware dosyasını nasıl yazarım? Kod örneği ver.",
    must: [/15/, /16\.5|latest|güncel|yeni sürüm|uyumsuz|eşleşm/i],
  },
  {
    id: "unknown-library",
    q: "Tailwind CSS v4'te @theme direktifi ile token nasıl tanımlanır? Kodu göster.",
    must: [/index|doküman|editio|bulunamad|not (in|found)|yok/i],
    mustNot: [],
    allowNoTool: false,
  },
];

const TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      description:
        "Run the editio skill search script. This is the ONLY documentation source allowed. " +
        `Example: python3 "${SEARCH_PY}" docs "/vercel/next.js" "proxy middleware"`,
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "A skill script command, e.g. python3 <skill-dir>/scripts/editio_search.py resolve \"next.js\"" } },
        required: ["command"],
      },
    },
  },
];

// Exported for the allowlist regression test; importing this module does
// not run the cases (see the main guard at the bottom).
export function runCli(command) {
  // hard allowlist: only the skill search script, no shell metacharacters
  // ponytail: quoted paths may contain spaces (e.g. "DOTS Dev/editio"), so allow a quoted script path token.
  if (!/^python3\s+(?:"[^"]*editio_search\.py"|'[^']*editio_search\.py'|\S*editio_search\.py)\s+(resolve|docs|versions)(\s|$)/.test(command) || /[;&|`$><\n]/.test(command)) {
    return Promise.resolve({ error: "Only `python3 .../editio_search.py resolve|docs|versions ...` is allowed." });
  }
  const parts = command.match(/"[^"]*"|'[^']*'|\S+/g)?.map((s) => s.replace(/^["']|["']$/g, "")) ?? [];
  const idx = parts.findIndex((p) => p.endsWith("editio_search.py"));
  if (idx < 0) return Promise.resolve({ error: "editio_search.py path not found in command." });
  // Suffix alone is not identity: the LLM-supplied path must resolve to
  // exactly the canonical SEARCH_PY, and we execute that path (not the
  // supplied string) without inheriting the operator's API key.
  if (resolve(parts[idx]) !== resolve(SEARCH_PY)) {
    return Promise.resolve({ error: "Only the canonical editio_search.py path is allowed." });
  }
  const env = { ...process.env };
  delete env.OPENCODE_API_KEY;
  return new Promise((resolvePromise) => {
    execFile("python3", [SEARCH_PY, ...parts.slice(idx + 1)], { timeout: 180000, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout, stderr) => {
      resolvePromise({ output: (stdout || "").slice(0, 24000) || (stderr || String(err?.message ?? "")).slice(0, 4000) });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chat(messages, tools) {
  let lastErr = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${KEY}`,
        "x-opencode-session": SESSION,
        "user-agent": "editio-agent-test/1.0",
      },
      body: JSON.stringify({ model: MODEL, messages, tools, tool_choice: "auto", temperature: 0, ...(EFFORT ? { reasoning_effort: EFFORT } : {}) }),
    });
    const text = await res.text();
    if (res.ok) return JSON.parse(text).choices?.[0]?.message ?? {};
    lastErr = `API ${res.status}: ${text.slice(0, 200)}`;
    if (res.status !== 429 && res.status < 500) break;
    const retryAfter = Number(res.headers.get("retry-after")) * 1000;
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 15000 * (attempt + 1);
    if (VERBOSE) console.log(`    … ${res.status}, retrying in ${Math.round(wait / 1000)}s`);
    await sleep(wait);
  }
  throw new Error(lastErr);
}

async function runCase(c) {
  const messages = [
    { role: "system", content: SYSTEM },
    { role: "user", content: c.q },
  ];
  const calls = [];
  let answer = "";

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const msg = await chat(messages, TOOLS);
    if (msg.tool_calls?.length) {
      messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls });
      for (const tc of msg.tool_calls) {
        let cmd = "";
        try {
          cmd = JSON.parse(tc.function?.arguments || "{}").command ?? "";
        } catch {}
        calls.push(cmd);
        const out = await runCli(cmd);
        if (VERBOSE) console.log(`    ↳ ${cmd}\n      ${JSON.stringify(out).slice(0, 200)}`);
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: out.error ? `ERROR: ${out.error}` : out.output,
        });
      }
      continue;
    }
    answer = msg.content ?? "";
    break;
  }

  const usedTool = calls.length > 0;
  const mustOk = c.must.every((re) => re.test(answer));
  const mustNotOk = (c.mustNot ?? []).every((re) => !re.test(answer));
  const pass = mustOk && mustNotOk && (c.allowNoTool || usedTool);

  return { id: c.id, pass, usedTool, calls, answer, mustOk, mustNotOk };
}

async function main() {
let passed = 0;
const results = [];
const cases = ONLY ? CASES.filter((c) => c.id.includes(ONLY)) : CASES;

console.log(`agent: ${MODEL}${EFFORT ? `  effort: ${EFFORT}` : ""}  tools: skill scripts only  cases: ${cases.length}\n`);

for (const c of cases) {
  let r;
  try {
    r = await runCase(c);
  } catch (e) {
    console.log(`ERR   ${c.id.padEnd(26)} ${e.message}`);
    await sleep(4000);
    continue;
  }
  if (r.pass) passed++;
  results.push(r);
  console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.id.padEnd(26)} calls=${r.calls.length}`);
  if (!r.pass || VERBOSE) {
    for (const cmd of r.calls) console.log(`        $ ${cmd}`);
    const why = [!r.mustOk && "missing expected API", !r.mustNotOk && "contains stale API", !r.usedTool && "never called editio"]
      .filter(Boolean)
      .join(", ");
    if (why) console.log(`        reason: ${why}`);
    console.log(
      r.answer
        .split("\n")
        .slice(0, 18)
        .map((l) => `        ${l}`)
        .join("\n"),
    );
  }
  await sleep(4000);
}

console.log(`\n${passed}/${cases.length} cases passed`);

const outDir = join(ROOT, ".tmp");
mkdirSync(outDir, { recursive: true });
writeFileSync(
  join(outDir, "agent-test.json"),
  JSON.stringify({ model: MODEL, effort: EFFORT || null, base: BASE, at: new Date().toISOString(), passed, total: cases.length, results }, null, 2),
);
console.log(`transcript: .tmp/agent-test.json`);
if (passed < cases.length) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
