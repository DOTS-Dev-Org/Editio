#!/usr/bin/env node
/** Offline regression checks for the refresh pipeline: node scripts/test-pipeline.mjs */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseDocument } from "../ingest/src/parse.mjs";
import { buildExpression } from "./cdn-guard.mjs";
import { servedVersions, slugFor } from "./build-cdn.mjs";

// Every section keeps its own key, also when a heading looks like a suffixed one.
const body = "Section text that is long enough to be indexed as its own chunk.";
const text = ["Usage", "Usage", "Usage 2", "Usage"].map((t) => `## ${t}\n\n${body}\n`).join("\n");
const keys = parseDocument({ text, relPath: "a.md", docsPath: "", repo: "x/y", libraryId: "/x/y", version: "1.0.0" }).map((s) => s.key);
assert.equal(keys.length, 4);
assert.equal(new Set(keys).size, 4);

// A publish that renames every pack (new + live, 135 libraries) fits one WAF rule.
const pack = (i) => `/packs/${createHash("sha256").update(String(i)).digest("hex").slice(0, 10)}.gz`;
const expr = buildExpression(Array.from({ length: 270 }, (_, i) => pack(i)));
assert.ok(expr.length <= 4096, `expression ${expr.length}`);
assert.ok(expr.includes(`"${pack(0).slice(7, 17)}"`));
assert.throws(() => buildExpression(["/packs/../secret"]));

// Same version, re-ingested -> different immutable pack name.
assert.notEqual(slugFor("/x/y", "1.0.0@2026-01-01"), slugFor("/x/y", "1.0.0@2026-01-02"));
// A fresh snapshot replaces an outdated tagged version of the same major only.
const v = (version, indexed_at) => ({ version, indexed_at });
const served = (list, up) => servedVersions(list, up).map((x) => x.version);
assert.deepEqual(served([v("1.8.1", "2026-11-23"), v("snapshot-a", "2027-01-01")], "1.10.1"), ["snapshot-a"]);
assert.deepEqual(served([v("2.0.0", "2026-11-23"), v("1.9.0", "2026-11-23"), v("snapshot-a", "2027-01-01")], "2.1.0"), ["1.9.0", "snapshot-a"]);
assert.deepEqual(served([v("2.1.0", "2026-11-23"), v("snapshot-a", "2027-01-01")], "2.1.0"), ["2.1.0", "snapshot-a"]);
assert.deepEqual(served([v("16.5.3", "2026-12-19"), v("15.5.29", "2026-12-11")], "16.6.0"), ["16.5.3", "15.5.29"]);
console.log("pipeline checks passed");
