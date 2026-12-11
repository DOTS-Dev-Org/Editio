/** Version discovery for each supported source type. */

const UA = { "user-agent": "editio-ingest/1.0 (+https://github.com/DOTS-Dev-Org/editio)" };

function cmp(a, b) {
  const pa = a.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === "number" && typeof y === "number") {
      if (x !== y) return x - y;
    } else if (String(x) !== String(y)) {
      return String(x).localeCompare(String(y));
    }
  }
  return 0;
}

/** Turn arbitrary tag names into a comparable version string. */
function normalizeTag(tag) {
  let t = String(tag).trim();
  t = t.replace(/^refs\/tags\//, "");
  t = t.replace(/^(releases\/)?(gcc|llvm|clang|go|jdk|swift|node|ruby|php|nasm|v|V|REL_|rel-|release-|Release-|R-|GROOVY_)/i, "");
  t = t.replace(/-RELEASE$/i, "").replace(/[_-]?RELEASE$/i, "");
  t = t.replace(/_/g, ".");
  t = t.replace(/\+/g, ".");
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(t);
  if (!m) return t;
  return [m[1], m[2] ?? "0", m[3] ?? "0"].join(".");
}

function latestOf(versions) {
  const clean = versions
    .map((v) => normalizeTag(v))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  const pool = clean.length ? clean : versions.map((v) => String(v).replace(/^v/, ""));
  if (!pool.length) return null;
  const sorted = pool.sort(cmp);
  if (clean.length) {
    // ponytail: junk tags (libgcj-2.95.1 etc.) normalize into the same pool and
    // pollute the median, e.g. gcc-mirror tags land at median major 9 while
    // the real line is 16.x. Outlier math that assumes bulk tags are sane is
    // unsafe here — latestOf stays dumb; run.mjs is the safeguard (zero-file
    // guard + a docsRef pinned to the real release line). Upgrade path: use
    // the GitHub releases API for same-repo tags instead of ls-remote.
    return sorted.at(-1) ?? null;
  }
  return sorted.at(-1) ?? null;
}

const MAX_JSON_BYTES = 32 * 1024 * 1024;

async function getJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  if (!res.body) return res.json();
  // Cap bytes while streaming: res.json() would buffer an unbounded body
  // (the git ls-remote sibling path caps maxBuffer at 128MB).
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_JSON_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`${url} -> body exceeds ${MAX_JSON_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function resolveVersion(source) {
  if (!source || source.type === "static") return { version: "latest" };

  try {
    switch (source.type) {
      case "npm": {
        const data = await getJson(`https://registry.npmjs.org/${encodeURIComponent(source.package)}`);
        const versions = Object.keys(data.versions ?? {});
        const latest = data["dist-tags"]?.latest ?? latestOf(versions);
        return { version: latest };
      }
      case "pypi": {
        const data = await getJson(`https://pypi.org/pypi/${encodeURIComponent(source.package)}/json`);
        const versions = Object.keys(data.releases ?? {});
        return { version: data.info?.version ?? latestOf(versions) };
      }
      case "crates": {
        const data = await getJson(`https://crates.io/api/v1/crates/${encodeURIComponent(source.package)}`);
        const versions = (data.versions ?? []).map((v) => v.num);
        return { version: data.crate?.max_stable_version ?? latestOf(versions) };
      }
      case "nuget": {
        const pkg = source.package.toLowerCase();
        const data = await getJson(`https://api.nuget.org/v3-flatcontainer/${pkg}/index.json`);
        const versions = data.versions ?? [];
        return { version: latestOf(versions) };
      }
      case "maven": {
        // Canonical central metadata (<release>), not Solr top-200: the gav
        // search is score-sorted (spring-boot returned 3.5.3 while the real
        // release is 4.2.0) and intermittently times out (-> "latest").
        const [group, artifact] = String(source.package).split(":");
        const path = `${String(group).replaceAll(".", "/")}/${artifact}`;
        const res = await fetch(`https://repo.maven.apache.org/maven2/${path}/maven-metadata.xml`, {
          headers: UA, signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw new Error(`maven-metadata ${path} -> HTTP ${res.status}`);
        const xml = await res.text();
        const release = /<release>([^<]+)<\/release>/.exec(xml)?.[1] ?? /<latest>([^<]+)<\/latest>/.exec(xml)?.[1];
        if (release) return { version: release.trim() };
        return { version: latestOf([...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1])) };
      }
      case "packagist": {
        const data = await getJson(`https://repo.packagist.org/p2/${source.package}.json`);
        const versions = Object.keys(data.packages?.[source.package]?.reduce((acc, v) => ((acc[v.version] = 1), acc), {}) ?? {});
        return { version: latestOf(versions) };
      }
      case "rubygems": {
        const data = await getJson(`https://rubygems.org/api/v1/versions/${encodeURIComponent(source.package)}.json`);
        const versions = (data ?? []).map((v) => v.number);
        return { version: latestOf(versions) };
      }
      case "github-tags": {
        const out = await exec("git", ["ls-remote", "--tags", "--refs", `https://github.com/${source.package}.git`], EXEC_OPTS);
        let tags = out.stdout
          .split("\n")
          .map((l) => l.split("refs/tags/")[1])
          .filter(Boolean);
        if (source.tagPattern) {
          const re = new RegExp(source.tagPattern, "i");
          const kept = tags.filter((t) => re.test(t));
          if (kept.length) tags = kept;
        }
        const version = latestOf(tags);
        const ref = tags.find((t) => normalizeTag(t) === version) ?? null;
        return { version: version ?? "latest", ref };
      }
      default:
        return { version: "latest" };
    }
  } catch {
    return { version: "latest" };
  }
}

import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
const EXEC_OPTS = { maxBuffer: 128 * 1024 * 1024, timeout: 120000 };
