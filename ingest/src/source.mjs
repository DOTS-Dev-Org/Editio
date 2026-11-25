/** Sparse git checkout of a docs subtree. */
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

const run = promisify(exec);

export async function sparseCheckout({ repo, docsPath, branch = "HEAD", timeoutMs = 300000 }) {
  const dir = await mkdtemp(join(tmpdir(), "editio-"));
  const url = `https://github.com/${repo}.git`;
  try {
    const branchArg = branch && branch !== "HEAD" ? `--branch ${branch}` : "";
    await run(`git clone --depth 1 --filter=blob:none --sparse ${branchArg} ${url} .`, {
      cwd: dir,
      maxBuffer: 1024 * 1024 * 64,
      timeout: timeoutMs,
    });
    if (docsPath && docsPath !== "." && docsPath !== "") {
      await run(`git sparse-checkout set --no-cone "${docsPath}"`, {
        cwd: dir,
        maxBuffer: 1024 * 1024 * 64,
        timeout: timeoutMs,
      });
    } else {
      await run(`git sparse-checkout disable`, { cwd: dir, timeout: timeoutMs }).catch(() => {});
    }
    const commit = (await run("git rev-parse HEAD", { cwd: dir })).stdout.trim();
    return { dir, commit };
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`clone ${repo} failed: ${String(e?.message ?? e).split("\n")[0]}`);
  }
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
        found.push({ rel, full, size: st.size });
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
  return scored.slice(0, maxFiles);
}
