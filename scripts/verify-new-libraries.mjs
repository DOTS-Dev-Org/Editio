#!/usr/bin/env node
/**
 * verify-new-libraries.mjs — live post-ingest check for the 54 sources added
 * in the frontend/AI/mobile/backend batch.
 *
 *   node scripts/verify-new-libraries.mjs
 *   node scripts/verify-new-libraries.mjs --api http://127.0.0.1:8788 --only swiftui,pydantic
 *
 * Exits 1 if any library returns no sections, quality=none, or HTTP error.
 * Run after the D1 daily row-read quota resets (or against a local worker).
 */
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
// Default API = local `cd worker && npx wrangler dev` (remote D1 binding): the
// Worker has no public URL any more, so these dev checks run against a local dev server.
const API = (argOf("api", process.env.EDITIO_API || "http://localhost:8787")).replace(/\/+$/, "");
const ONLY = (argOf("only", "") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const CASES = [
  { id: "/tailwindlabs/tailwindcss.com", q: "display flex" },
  { id: "/shadcn-ui/ui", q: "button component" },
  { id: "/radix-ui/website", q: "dialog" },
  { id: "/TanStack/router", q: "createRouter" },
  { id: "/reduxjs/redux-toolkit", q: "configureStore" },
  { id: "/motiondivision/motion", q: "animate" },
  { id: "/mrdoob/three.js", q: "AmbientLight" },
  { id: "/pmndrs/react-three-fiber", q: "useFrame" },
  { id: "/colinhacks/zod", q: "z.object" },
  { id: "/pydantic/pydantic", q: "BaseModel" },
  { id: "/trpc/trpc", q: "createTRPCRouter" },
  { id: "/nextauthjs/next-auth", q: "NextAuth" },
  { id: "/clerk/clerk-docs", q: "clerkMiddleware" },
  { id: "/better-auth/better-auth", q: "betterAuth" },
  { id: "/apple/swiftui", q: "Text" },
  { id: "/apple/swiftdata", q: "ModelContext" },
  { id: "/android/compose", q: "Jetchat" },
  { id: "/expo/expo", q: "Expo Router" },
  { id: "/tauri-apps/tauri", q: "invoke" },
  { id: "/AvaloniaUI/Avalonia", q: "DataContext" },
  { id: "/stripe/stripe-node", q: "webhooks" },
  { id: "/stripe/react-stripe-js", q: "Elements" },
  { id: "/cloudflare/workers", q: "fetch handler" },
  { id: "/honojs/hono", q: "routing" },
  { id: "/docker/compose", q: "services" },
  { id: "/kubernetes/kubernetes", q: "Pod" },
  { id: "/supabase/supabase", q: "createClient" },
  { id: "/sqlalchemy/sqlalchemy", q: "Session" },
  { id: "/sqlalchemy/alembic", q: "revision" },
  { id: "/Automattic/mongoose", q: "Schema" },
  { id: "/firebase/firebase-js-sdk", q: "initializeApp" },
  { id: "/vercel/ai", q: "generateText" },
  { id: "/langchain-ai/langchain", q: "agent" },
  { id: "/langchain-ai/langgraph", q: "StateGraph" },
  { id: "/run-llama/llama_index", q: "VectorStoreIndex" },
  { id: "/openai/openai-node", q: "responses" },
  { id: "/anthropics/anthropic-sdk-python", q: "messages" },
  { id: "/google/genai", q: "GoogleGenAI" },
  { id: "/modelcontextprotocol/modelcontextprotocol", q: "McpServer" },
  { id: "/ollama/ollama", q: "generate" },
  { id: "/ollama/ollama-js", q: "chat" },
  { id: "/ollama/ollama-python", q: "chat" },
  { id: "/vllm-project/vllm", q: "LLM" },
  { id: "/ggml-org/llama.cpp", q: "llama-cli" },
  { id: "/abetlen/llama-cpp-python", q: "Llama" },
  { id: "/huggingface/transformers", q: "AutoModel" },
  { id: "/huggingface/diffusers", q: "StableDiffusionPipeline" },
  { id: "/docling-project/docling", q: "DocumentConverter" },
  { id: "/Unstructured-IO/unstructured", q: "partition" },
  { id: "/pymupdf/PyMuPDF", q: "fitz" },
  { id: "/livekit/agents", q: "AgentSession" },
  { id: "/deepgram/deepgram-python-sdk", q: "listen" },
  { id: "/elevenlabs/elevenlabs-js", q: "textToSpeech" },
  { id: "/FFmpeg/FFmpeg", q: "filter_complex" },
];

async function getJson(path, params = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("_cb", String(Date.now()));
  const res = await fetch(url, { headers: { accept: "application/json" } });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

const selected = CASES.filter(
  (c) => !ONLY.length || ONLY.some((n) => c.id.toLowerCase().includes(n)),
);

try {
  const { res, body } = await getJson("/v1/stats");
  if (!res.ok) {
    console.log(`STATS  HTTP ${res.status}: ${body?.error?.message?.slice(0, 120) ?? ""}`);
  } else {
    console.log(`STATS  libraries=${body.libraries} versions=${body.versions} chunks=${body.chunks}`);
  }
} catch (e) {
  console.log(`STATS  fetch failed: ${e.message}`);
}

let ok = 0;
let bad = 0;
for (const c of selected) {
  let res, body;
  try {
    ({ res, body } = await getJson("/v1/docs", { libraryId: c.id, query: c.q, limit: "3" }));
  } catch (e) {
    bad++;
    console.log(`ERR    ${c.id.padEnd(48)} ${c.q.padEnd(24)} ${e.message}`);
    continue;
  }
  const sections = body.sections ?? [];
  const pass = res.ok && sections.length > 0 && body.quality !== "none";
  if (pass) ok++;
  else bad++;
  const mark = pass ? "OK  " : "FAIL";
  const head = sections[0]?.title ? ` | ${String(sections[0].title).slice(0, 48)}` : "";
  const err = !res.ok ? ` HTTP ${res.status} ${body?.error?.message?.slice(0, 80) ?? ""}` : "";
  console.log(
    `${mark} ${c.id.padEnd(48)} ${c.q.padEnd(24)} q=${String(body.quality ?? "-").padEnd(6)} n=${sections.length}${head}${err}`,
  );
}

console.log(`\nverified: ${ok}/${selected.length} ok, ${bad} failed`);
if (bad) process.exitCode = 1;
