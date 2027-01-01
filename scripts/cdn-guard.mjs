#!/usr/bin/env node
/**
 * cdn-guard.mjs — WAF allowlist for editiocdn.dots.net.tr (Free plan, no regex).
 *
 * Every request that could miss the edge cache costs an R2 Class B op, so the
 * zone blocks everything on the CDN host except:
 *   GET, empty query string, path exactly /catalog.json, /catalog.json.sig,
 *   /stats.json or a pack listed in the new (./cdn-dist) or live catalog.
 * Blocked: HEAD (never edge-cached -> HeadObject per request), query strings
 * (cache-key busting), unknown paths (uncached 404 -> GetObject per request).
 * Allowed paths are all edge-cached (Cache Rules), so organic misses are bounded
 * by tiers x TTL, not by request volume.
 *
 * Upserts one rule (matched by DESCRIPTION) in the zone's custom firewall
 * ruleset via per-rule endpoints — other rules in the shared zone are untouched.
 *
 *   node scripts/cdn-guard.mjs [--dist cdn-dist] [--dry]
 * Auth: CLOUDFLARE_API_TOKEN or MIVO_CF_API_TOKEN (Zone WAF Edit on dots.net.tr).
 * Run by upload-cdn.sh after packs, before catalog: new packs are allowed before
 * any client can see a catalog pointing at them.
 *
 * ponytail: allowlist = new ∪ live catalog only. A client holding a catalog two
 * publishes old (two publishes within its 1h cache) gets 403 on a dropped pack
 * until its catalog refreshes. Upgrade path: keep the last N catalogs' packs.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const DIST = args.includes("--dist") ? args[args.indexOf("--dist") + 1] : join(ROOT, "cdn-dist");
const DRY = args.includes("--dry");
const HOST = "editiocdn.dots.net.tr";
const ZONE = "dots.net.tr";
const DESCRIPTION = "editio CDN: allowlist (GET, no query, known files only) — managed by scripts/cdn-guard.mjs";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || process.env.MIVO_CF_API_TOKEN || "";
const API = "https://api.cloudflare.com/client/v4";
const SAFE_PATH = /^\/packs\/[0-9a-f]{10}\.gz$/; // build-cdn.mjs slugFor
const MAX_EXPR = 4096; // Cloudflare per-rule expression limit (Free plan)

function packsOf(catalog) {
  return (catalog?.libraries ?? []).filter((l) => l.pack).map((l) => `/${l.pack}`);
}

export function buildExpression(paths) {
  const all = [...new Set(["/catalog.json", "/catalog.json.sig", "/stats.json", ...paths])].sort();
  for (const p of all) {
    if (p !== "/catalog.json" && p !== "/catalog.json.sig" && p !== "/stats.json" && !SAFE_PATH.test(p)) {
      throw new Error(`refusing unsafe path in allowlist: ${JSON.stringify(p)}`);
    }
  }
  // Packs are matched by their 10-char hash, not the full path: one publish can
  // rename every pack, and new ∪ live full paths did not fit (213 packs were
  // 5090 chars, which blocked every publish from 2026-12-18). Length, prefix
  // and suffix checks keep the match exact.
  const P = "http.request.uri.path";
  const fixed = all.filter((p) => !SAFE_PATH.test(p)).map((p) => `"${p}"`).join(" ");
  const packs = all.filter((p) => SAFE_PATH.test(p)).map((p) => `"${p.slice(7, 17)}"`).join(" ");
  const packRule = packs
    ? ` or (len(${P}) eq 20 and starts_with(${P}, "/packs/") and ends_with(${P}, ".gz") and substring(${P}, 7, 17) in {${packs}})`
    : "";
  return `(http.host eq "${HOST}" and not (http.request.method eq "GET" and http.request.uri.query eq "" and (${P} in {${fixed}}${packRule})))`;
}

async function cf(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    throw new Error(`${init.method ?? "GET"} ${path} -> HTTP ${res.status} ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.result;
}

async function main() {
  const paths = [];
  const distCatalog = join(DIST, "catalog.json");
  if (existsSync(distCatalog)) paths.push(...packsOf(JSON.parse(readFileSync(distCatalog, "utf8"))));
  const live = await fetch(`https://${HOST}/catalog.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (live) paths.push(...packsOf(live));
  // Legacy long names (pre-hash scheme) are dropped, not allowed: they do not
  // fit the 4096-char rule. Clients refetch the catalog hourly.
  const legacy = paths.filter((p) => !SAFE_PATH.test(p));
  const allowed = paths.filter((p) => SAFE_PATH.test(p));
  if (legacy.length) console.log(`skipping ${new Set(legacy).size} legacy pack paths`);
  // Never publish an allowlist without packs: that would block every client.
  if (!allowed.length) throw new Error("no packs found in new or live catalog — refusing to write an empty allowlist");
  const expression = buildExpression(allowed);
  console.log(`allowlist: ${new Set(allowed).size} packs, expression ${expression.length}/${MAX_EXPR} chars`);
  if (expression.length > MAX_EXPR) {
    throw new Error(`expression ${expression.length} > ${MAX_EXPR} chars: too many packs for one Free-plan rule`);
  }
  if (expression.length > MAX_EXPR * 0.85) console.warn(`::warning::cdn-guard allowlist at ${expression.length}/${MAX_EXPR} chars`);
  if (DRY) return;
  if (!TOKEN) throw new Error("CLOUDFLARE_API_TOKEN or MIVO_CF_API_TOKEN is required");

  const [zone] = await cf(`/zones?name=${ZONE}`);
  if (!zone) throw new Error(`zone ${ZONE} not visible to this token`);
  const rs = await cf(`/zones/${zone.id}/rulesets/phases/http_request_firewall_custom/entrypoint`);
  const rule = { description: DESCRIPTION, expression, action: "block", enabled: true };
  const existing = (rs.rules ?? []).find((r) => r.description === DESCRIPTION);
  if (existing) {
    await cf(`/zones/${zone.id}/rulesets/${rs.id}/rules/${existing.id}`, { method: "PATCH", body: JSON.stringify(rule) });
    console.log(`updated rule ${existing.id}`);
  } else {
    const out = await cf(`/zones/${zone.id}/rulesets/${rs.id}/rules`, { method: "POST", body: JSON.stringify(rule) });
    console.log(`created rule ${out.rules.at(-1).id}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(`cdn-guard: ${e.message}`);
    process.exit(1);
  });
}
