/**
 * Direct D1 access over the Cloudflare REST API. There is no public API
 * (permanent rule): the Worker has no public URL and runs only its daily
 * cron; its /v1/* routes serve solely under local `wrangler dev`.
 *
 * Auth: EDITIO_CF_API_TOKEN / EDITIO_CF_ACCOUNT_ID (aliases CLOUDFLARE_API_TOKEN /
 * CLOUDFLARE_ACCOUNT_ID). The token needs D1 Edit; the quota guard also needs
 * Account Analytics Read. Database id comes from worker/wrangler.toml.
 *
 * Billing: same rows read/written as the Worker binding (D1 pricing has no
 * separate REST charge). The API is rate limited to 1200 requests / 5 min per
 * user; 429 and transient 5xx are retried with backoff.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const API = "https://api.cloudflare.com/client/v4";

// ponytail: 40M of the 50M included monthly rows written (Workers Paid). Measured
// cost: 3 rows written per chunk insert (table + index + FTS). Upgrade path: make
// it a repo variable if the plan changes.
export const MONTHLY_WRITE_BUDGET = Number(process.env.EDITIO_D1_WRITE_BUDGET ?? 40_000_000);

function env() {
  const token = process.env.EDITIO_CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || "";
  const account = process.env.EDITIO_CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || "";
  if (!token || !account) throw new Error("EDITIO_CF_API_TOKEN and EDITIO_CF_ACCOUNT_ID are required");
  return { token, account };
}

let dbId = null;
function databaseId() {
  if (dbId) return dbId;
  const m = /database_id\s*=\s*"([^"]+)"/.exec(readFileSync(join(ROOT, "worker", "wrangler.toml"), "utf8"));
  if (!m) throw new Error("database_id not found in worker/wrangler.toml");
  dbId = m[1];
  return dbId;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Client-side throttle: at most ~3 req/s across all concurrent callers, under
// the 1200/5min (4/s) account-wide API limit. Exceeding it blocks every API
// call (wrangler included) for 5 minutes.
const MIN_GAP_MS = 340;
let nextSlot = 0;
async function throttle() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

async function cfFetch(path, body) {
  const { token } = env();
  for (let attempt = 0; ; attempt++) {
    let res;
    await throttle();
    try {
      res = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      });
    } catch (e) {
      if (attempt >= 5) throw e;
      await sleep(2000 * 2 ** attempt);
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      const wait = Number(res.headers.get("retry-after")) * 1000 || 5000 * 2 ** attempt;
      await sleep(Math.min(wait, 310000));
      continue;
    }
    if (!res.ok || data.success === false) {
      throw new Error(`${path} -> HTTP ${res.status} ${JSON.stringify(data.errors ?? data).slice(0, 400)}`);
    }
    return data;
  }
}

/** Run statements as one D1 batch (one transaction). stmts: [{sql, params}] */
export async function d1Batch(stmts) {
  if (!stmts.length) return [];
  const { account } = env();
  const data = await cfFetch(`/accounts/${account}/d1/database/${databaseId()}/query`, {
    batch: stmts.map((s) => ({ sql: s.sql, params: (s.params ?? []).map((p) => (p === undefined ? null : p)) })),
  });
  for (const r of data.result ?? []) {
    if (r.success === false) throw new Error(`d1 statement failed: ${JSON.stringify(r).slice(0, 400)}`);
  }
  return data.result ?? [];
}

/** Single statement -> result rows. */
export async function d1All(sql, params = []) {
  const [r] = await d1Batch([{ sql, params }]);
  return r?.results ?? [];
}

/** Rows written this calendar month (UTC) from D1 analytics. */
export async function monthRowsWritten(now = new Date()) {
  const { account } = env();
  const start = `${now.toISOString().slice(0, 8)}01`;
  const end = now.toISOString().slice(0, 10);
  const data = await cfFetch(`/graphql`, {
    query: `query($a:String!,$s:Date!,$e:Date!){viewer{accounts(filter:{accountTag:$a}){d1AnalyticsAdaptiveGroups(limit:1000,filter:{date_geq:$s,date_leq:$e}){sum{rowsWritten}}}}}`,
    variables: { a: account, s: start, e: end },
  });
  if (data.errors?.length) throw new Error(`analytics: ${JSON.stringify(data.errors).slice(0, 300)}`);
  const groups = data.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
  return groups.reduce((n, g) => n + (g.sum?.rowsWritten ?? 0), 0);
}

// In-process reservation for concurrent pushers: assertWriteBudget alone is
// check-then-act (every concurrent library passes against the same usage
// snapshot). Callers reserve here and release when their writes finish.
let reservedRows = 0;

/** Throws when this month's writes passed the budget (fails closed on analytics errors). */
export async function assertWriteBudget(extraRows = 0) {
  const used = await monthRowsWritten();
  if (used + reservedRows + extraRows > MONTHLY_WRITE_BUDGET) {
    throw new Error(
      `D1 write budget: ${used.toLocaleString()} used + ${reservedRows.toLocaleString()} reserved + ${extraRows.toLocaleString()} planned > ${MONTHLY_WRITE_BUDGET.toLocaleString()} this month — refusing to write (raise EDITIO_D1_WRITE_BUDGET only after checking billing)`,
    );
  }
  reservedRows += extraRows;
  return used;
}

export function releaseWriteBudget(extraRows = 0) {
  reservedRows = Math.max(0, reservedRows - extraRows);
}
