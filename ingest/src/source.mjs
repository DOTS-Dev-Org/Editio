/** Sparse git checkout of a docs subtree. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readdir, stat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

const run = promisify(execFile);
const OPTS = { maxBuffer: 1024 * 1024 * 64, timeout: 300000 };

const REF_OK = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
function safeRef(ref) {
  return typeof ref === "string" && REF_OK.test(ref) && !ref.includes("..") && !ref.includes("//") ? ref : null;
}

export async function sparseCheckout({ repo, docsPath, branch = "HEAD" }) {
  const dir = await mkdtemp(join(tmpdir(), "editio-"));
  const url = `https://github.com/${repo}.git`;
  const safeBranch = branch === "HEAD" ? null : safeRef(branch);
  try {
    const cloneArgs = ["clone", "--depth", "1", "--filter=blob:none", "--sparse"];
    if (safeBranch) cloneArgs.push("--branch", safeBranch);
    cloneArgs.push(url, ".");
    await run("git", cloneArgs, { cwd: dir, ...OPTS });
    if (docsPath && docsPath !== "." && docsPath !== "") {
      await run("git", ["sparse-checkout", "set", "--no-cone", docsPath], { cwd: dir, ...OPTS });
    } else {
      await run("git", ["sparse-checkout", "disable"], { cwd: dir, ...OPTS }).catch(() => {});
    }
    const commit = (await run("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    return { dir, commit };
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`clone ${repo}@${safeBranch ?? "HEAD"} failed: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

/**
 * Find which ref in the docs repo corresponds to a resolved version.
 * Priority: catalog `docsRef` template > same-repo version tag (`versionRef`)
 * > `v<version>` / `<version>`. Returns kind "tag" (exact release content),
 * "branch", or "head" (docs HEAD — caller must label it snapshot-, not exact).
 */
export async function resolveDocsRef({ repo, docsRef, version, versionRef }) {
  const url = `https://github.com/${repo}.git`;
  const versionRefSafe = safeRef(versionRef);
  // {major}/{minor} placeholders: release-line branches like `4.2.x` for
  // repos whose docs live on the release branch (spring-boot: branch docs
  // track the current release line; missing branch falls through to tags).
  const vm = /^v?(\d+)(?:\.(\d+))?/.exec(String(version ?? "").trim());
  const expandDocsRef = (tpl) => String(tpl)
    .replaceAll("{version}", String(version ?? ""))
    .replaceAll("{major}", vm?.[1] ?? "")
    .replaceAll("{minor}", vm?.[2] ?? "");
  const candidates = [
    docsRef ? safeRef(expandDocsRef(docsRef)) : null,
    versionRefSafe,
    version && version !== "latest" ? safeRef(`v${version}`) : null,
    version && version !== "latest" ? safeRef(String(version)) : null,
  ].filter((c, i, a) => c && a.indexOf(c) === i);

  const patterns = ["HEAD"];
  for (const c of candidates) patterns.push(`refs/tags/${c}`, `refs/tags/${c}^{}`, `refs/heads/${c}`);
  const { stdout } = await run("git", ["ls-remote", "--exit-code", url, ...patterns], { timeout: 60000 });
  const map = new Map();
  for (const line of stdout.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref) map.set(ref, sha);
  }
  for (const c of candidates) {
    const peeled = map.get(`refs/tags/${c}^{}`);
    const tag = map.get(`refs/tags/${c}`);
    if (peeled || tag) return { ref: c, kind: "tag", commit: peeled || tag };
    const head = map.get(`refs/heads/${c}`);
    if (head) return { ref: c, kind: "branch", commit: head };
  }
  return { ref: "HEAD", kind: "head", commit: map.get("HEAD") ?? null };
}

export async function cleanup(dir) {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

function globToRegex(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const re = esc
    .replace(/\*\*\//g, "\u0000SLASH\u0000")
    .replace(/\*\*/g, "\u0001ANY\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000SLASH\u0000/g, "(?:.*/)?")
    .replace(/\u0001ANY\u0001/g, ".*");
  return new RegExp(`^${re}$`, "i");
}

/**
 * Walk docsPath, return relative file paths matching include globs.
 */
const COMMON_EXCLUDE = [
  /(^|\/)(whatsnew|release[-_]?notes?|changelog|changes|news|go1\.\d+)(\/|\.|$)/i,
  /(^|\/)(license|licence|contributing|code_of_conduct|security|authors)(\.|$)/i,
];

const GOOD_DIR = /(^|\/)(library|reference|ref|guides?|docs?|documentation|tutorials?|handbook|manual|learn|api|topics|content|pages|language|builtins?|types)\//i;

export async function listFiles({ root, docsPath, include = ["**/*.md"], exclude = [], maxFiles = 300 }) {
  const base = docsPath && docsPath !== "." ? join(root, docsPath) : root;
  // Containment: a symlinked (or ../-escaping) docsPath must not redirect
  // reads outside the checkout. Symlinks below base are already skipped by
  // walk (Dirent is neither file nor directory); this guards base itself.
  let rootReal, baseReal;
  try {
    [rootReal, baseReal] = await Promise.all([realpath(root), realpath(base)]);
  } catch {
    return [];
  }
  if (baseReal !== rootReal && !baseReal.startsWith(rootReal + sep)) {
    throw new Error(`docsPath ${docsPath} resolves outside the checkout — refusing to read`);
  }
  const inc = include.map(globToRegex);
  const exc = exclude.map(globToRegex);
  const found = [];

  async function walk(dir) {
    if (found.length >= maxFiles * 6) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        const rel = relative(base, full).split(sep).join("/");
        if (exc.some((r) => r.test(rel))) continue;
        if (COMMON_EXCLUDE.some((r) => r.test(rel))) continue;
        if (!inc.some((r) => r.test(rel))) continue;
        const st = await stat(full).catch(() => null);
        if (!st || st.size === 0 || st.size > 2_000_000) continue;
        found.push({ rel, full });
      }
      if (found.length >= maxFiles * 6) return;
    }
  }

  await walk(base);

  // prefer deeper, meaningful docs over index/translation files
  const scored = found.map((f) => {
    let s = 0;
    if (/readme/i.test(f.rel)) s -= 20;
    if (/^(i18n|translations|locale|locales|zh|ja|ko|es|fr|de|ru|pt|ar|vi|tr)\//i.test(f.rel)) s -= 40;
    if (/changelog|release-notes|migrat/i.test(f.rel)) s -= 5;
    if (GOOD_DIR.test(f.rel)) s += 30;
    s += Math.min(20, f.rel.split("/").length);
    return { ...f, s };
  });

  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, maxFiles).map(({ rel, full }) => ({ rel, full }));
}
