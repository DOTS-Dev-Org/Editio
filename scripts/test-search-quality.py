#!/usr/bin/env python3
"""Offline quality regression tests for editio_search ranking/content fit.

Synthetic mini-packs reproduce real failure shapes seen in live packs:
- "QuerySet filter": the ``filter()`` API section (title = second query term,
  primary term only in its heading breadcrumb, perfect coverage) was buried
  at rank ~39 because flat exact-title promotion flattened every
  primary-anchor-led section above it.
- "proxy file convention export function": a junk section whose title merely
  starts with a generic query word ("File-based Metadata", pre-score 9x lower)
  was promoted to rank 2 by the same flat promotion.
- Long sections: the head-truncation window missed a late API signature
  because a generic word occurred early.
- --limit > 5: sequential budget left sections 6+ with empty/tiny content.

No network. Usage: python3 scripts/test-search-quality.py
"""
import importlib.util
import io
import json
import sys
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "editio_search", ROOT / "cli/skills/editio/scripts/editio_search.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

FAILURES = []


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")
    if not ok:
        FAILURES.append(name)


def sec(title, heading, page, content, **kw):
    return {"title": title, "heading_path": heading, "page": page,
            "content": content, "anchor": None, "lang": "en",
            "kind": "prose", "source_url": f"https://example.test/{page}", **kw}


# --- case 1: django-shaped "QuerySet filter" ---------------------------------
DJANGO = [
    sec("``QuerySet`` API", "``QuerySet`` API", "ref/models/querysets",
        ("The QuerySet class represents ... " * 12)
        + " Methods include filter and exclude, described elsewhere. " * 3),
    sec("``QuerySet``\\s are lazy", "Retrieving objects › Retrieving specific "
        "objects with filters › ``QuerySet``\\s are lazy", "topics/db/queries",
        "A QuerySet is lazy: the query is not executed until iterated. "
        "Filters are applied without hitting the database. " * 6),
    sec("``filter()``", "``QuerySet`` API › Methods that return new ``QuerySet``\\s › ``filter()``",
        "ref/models/querysets",
        ".. method:: filter(*args, **kwargs)\n\nReturns a new QuerySet "
        "containing objects that match the given lookup parameters."),
]

top, _ = mod.run_search(DJANGO, "QuerySet filter", None, 3)
titles = [mod.clean_title(s.get("title")) for s in top]
check("django: filter() section ranks first for 'QuerySet filter'",
      bool(titles) and "filter()" in titles[0], f"top1={titles[:1]}")

# --- case 2: next.js-shaped generic-anchor junk -------------------------------
NEXT = [
    sec("Proxy function", "Exports › Proxy function",
        "01-app/03-api-reference/03-file-conventions/proxy",
        "export function proxy(request) { return NextResponse.next() } " * 4),
    sec("`request`", "Params › `request`",
        "01-app/03-api-reference/03-file-conventions/proxy",
        "The request object passed to proxy. export function proxy middleware "
        "file convention headers request response. " * 8),
    sec("File-based Metadata", "Examples › File-based Metadata",
        "01-app/03-api-reference/04-functions/image-response",
        "You can use ImageResponse in a file to generate Open Graph images. "
        "export const alt = 'My site' and file based metadata examples. " * 4),
]
top, _ = mod.run_search(NEXT, "proxy file convention export function", None, 3)
titles = [mod.clean_title(s.get("title")) for s in top]
check("next.js: generic-word title junk stays out of top-2",
      len(titles) > 1 and "File-based" not in titles[1], f"top2={titles[:2]}")
check("next.js: proxy section still ranks first",
      bool(titles) and titles[0] == "Proxy function", f"top1={titles[:1]}")

# --- case 3: content fit windows around a late identifier ---------------------
long_content = ("middleware file convention overview and generic intro prose. " * 40
                + "```\nexport function proxy(request) { /* signature */ }\n```\n"
                + "trailing docs. " * 40)
fitted, cut = mod._fit_content(long_content, ["proxy", "middleware"], 1400)
check("fit: late signature kept when generic word hits early",
      "export function proxy" in fitted and len(fitted) <= 1410,
      f"len={len(fitted)} cut={cut}")


# --- case 4: budget split for limit > 5 (via cmd_docs, monkeypatched packs) ---
def fake_lib():
    return {"id": "/example/lib", "name": "Example", "homepage": "https://example.test",
            "pack": "fake.gz", "versions": [{"version": "1.0.0"}]}


def fake_pack():
    sections = [sec(f"Section {i}", f"Section {i}", "docs/page",
                    (f"proxy middleware guidance number {i}. " * 80),  # ~2.9k chars
                    source_url=f"https://example.test/docs/page#{i}")
                for i in range(10)]
    return {"version": "1.0.0", "sections": sections}


orig = (mod.load_catalog, mod.load_pack, mod._docs_budget_ok, mod.detect_manifest_version)
mod.load_catalog = lambda force=False: {"libraries": [fake_lib()]}
mod.load_pack = lambda lib: fake_pack()
mod._docs_budget_ok = lambda: True
mod.detect_manifest_version = lambda lib: (None, None, False)
try:
    buf = io.StringIO()
    with redirect_stdout(buf):
        mod.cmd_docs("/example/lib", "proxy middleware", None, None, 10)
    out = json.loads(buf.getvalue())
finally:
    mod.load_catalog, mod.load_pack, mod._docs_budget_ok, mod.detect_manifest_version = orig

lens = [len(s.get("content", "")) for s in out.get("sections", [])]
check("budget: limit=10 gives every section usable content (>=200 chars)",
      len(lens) == 10 and min(lens) >= 200, f"lens={lens}")
check("budget: total content stays within MAX_TOTAL_CHARS",
      sum(lens) <= mod.MAX_TOTAL_CHARS + 10 * 4, f"total={sum(lens)}")

# --- case 5: version sort key == cmp_version ordering --------------------------
vs = ["15.5.29", "snapshot-abc", "16.5.1", "16.5.1-beta.1", "v16.4.0", "latest", "5.2.10"]
want_desc = sorted(vs, key=lambda v: __import__("functools").cmp_to_key(mod.cmp_version)(v), reverse=True)
got_desc = mod.sorted_versions({"versions": [{"version": v} for v in vs]})
check("version key: tuple key matches cmp_version ordering",
      got_desc == want_desc, f"got={got_desc}")

# --- case 6: atomic catalog embedded-signature surgery -------------------------
raw = b'{"generated_at":"t","libraries":[],"_sig":"QUJD+/=="}'
emb = mod._embedded_placeholder(raw)
check("atomic: placeholder surgery extracts sig and blanks value",
      emb is not None and emb[1] == "QUJD+/==" and emb[0].count(b'"_sig":""') == 1
      and b"QUJD" not in emb[0],
      f"emb={emb}")
check("atomic: legacy catalog (no _sig) -> None",
      mod._embedded_placeholder(b'{"libraries":[]}') is None)
check("atomic: duplicated _sig needle -> None (fail closed)",
      mod._embedded_placeholder(b'{"_sig":"AA","y":"_sig":"AA"}') is None)
_seen = {}
_orig_verify = mod.verify_catalog_signature
mod.verify_catalog_signature = lambda data, sig: _seen.update(data=data, sig=sig) or True
try:
    ok = mod._catalog_ok(raw, b"ignored-legacy-sig")
finally:
    mod.verify_catalog_signature = _orig_verify
check("atomic: _catalog_ok verifies placeholder bytes, ignores legacy sig file",
      ok and _seen.get("sig") == "QUJD+/==" and _seen.get("data", b"").count(b'"_sig":""') == 1,
      f"seen_sig={_seen.get('sig')!r}")

print(f"\n{len(FAILURES)} failure(s)" if FAILURES else "\nall pass")
sys.exit(1 if FAILURES else 0)
