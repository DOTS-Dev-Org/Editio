/** Version discovery for each supported source type. */

const UA = { "user-agent": "docs7-ingest/1.0 (+https://github.com/DOTS-Dev-Org/context7)" };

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
export function normalizeTag(tag) {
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

export function latestOf(versions) {
  const clean = versions
    .map((v) => normalizeTag(v))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    .filter((v) => !/-(alpha|beta|rc|pre|next|canary|dev|snapshot|nightly|M\d|SNAPSHOT)/i.test(v));
  const pool = clean.length ? clean : versions.map((v) => String(v).replace(/^v/, ""));
  if (!pool.length) return null;
  return pool.sort(cmp).at(-1) ?? null;
}

async function getJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

export async function resolveVersion(source) {
  if (!source || source.type === "static") return { version: "latest", versions: ["latest"] };

  try {
    switch (source.type) {
      case "npm": {
        const data = await getJson(`https://registry.npmjs.org/${encodeURIComponent(source.package)}`);
        const versions = Object.keys(data.versions ?? {});
        const latest = data["dist-tags"]?.latest ?? latestOf(versions);
        return { version: latest, versions };
      }
      case "pypi": {
        const data = await getJson(`https://pypi.org/pypi/${encodeURIComponent(source.package)}/json`);
        const versions = Object.keys(data.releases ?? {});
        return { version: data.info?.version ?? latestOf(versions), versions };
      }
      case "crates": {
        const data = await getJson(`https://crates.io/api/v1/crates/${encodeURIComponent(source.package)}`);
        const versions = (data.versions ?? []).map((v) => v.num);
        return { version: data.crate?.max_stable_version ?? latestOf(versions), versions };
      }
      case "nuget": {
        const pkg = source.package.toLowerCase();
        const data = await getJson(`https://api.nuget.org/v3-flatcontainer/${pkg}/index.json`);
        const versions = data.versions ?? [];
        return { version: latestOf(versions), versions };
      }
      case "maven": {
        const [group, artifact] = String(source.package).split(":");
        const q = `g:${group} AND a:${artifact}`;
        const data = await getJson(
          `https://search.maven.org/solrsearch/select?q=${encodeURIComponent(q)}&core=gav&rows=200&wt=json`,
        );
        const versions = (data.response?.docs ?? []).map((d) => d.v);
        return { version: latestOf(versions), versions };
      }
      case "packagist": {
        const data = await getJson(`https://repo.packagist.org/p2/${source.package}.json`);
        const versions = Object.keys(data.packages?.[source.package]?.reduce((acc, v) => ((acc[v.version] = 1), acc), {}) ?? {});
        return { version: latestOf(versions), versions };
      }
      case "rubygems": {
        const data = await getJson(`https://rubygems.org/api/v1/versions/${encodeURIComponent(source.package)}.json`);
        const versions = (data ?? []).map((v) => v.number);
        return { version: latestOf(versions), versions };
      }
      case "pub": {
        const data = await getJson(`https://pub.dev/api/packages/${encodeURIComponent(source.package)}`);
        const versions = (data.versions ?? []).map((v) => v.version);
        return { version: data.latest?.version ?? latestOf(versions), versions };
      }
      case "github-tags": {
        const out = await exec(`git ls-remote --tags --refs https://github.com/${source.package}.git`, EXEC_OPTS);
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
        return { version: version ?? "latest", versions: tags };
      }
      default:
        return { version: "latest", versions: ["latest"] };
    }
  } catch (e) {
    return { version: "latest", versions: ["latest"], error: String(e?.message ?? e) };
  }
}

import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execCb);
const EXEC_OPTS = { maxBuffer: 128 * 1024 * 1024, timeout: 120000 };
