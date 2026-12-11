#!/usr/bin/env python3
"""Integration test: local CDN-pack search vs the probe.mjs top-1 cases.

Downloads catalog/packs from https://editiocdn.dots.net.tr into a temp HOME
and checks the API-reference section ranks first. Usage:
  python3 scripts/test-cdn-search.py
Exit 1 if results drop below the floor. The known remaining strict-title
miss is django "QuerySet filter" (the QuerySet API section precedes the
filter() section on the API too). Go stdlib (http.HandleFunc) and Rust
tokio (Function spawn) are covered via the pkg.go.dev/docs.rs crawls.
So local search must hold >=13/16 top-1 and >=14/16 top-5.
"""
import importlib.util
import os
import re
import sys
import tempfile
from pathlib import Path

os.environ["HOME"] = tempfile.mkdtemp(prefix="editio-cdn-test-")

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "editio_search", ROOT / "cli/skills/editio/scripts/editio_search.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

CASES = [
    ("/reactjs/react.dev", "useActionState", r"useActionState\("),
    ("/reactjs/react.dev", "useOptimistic", r"useOptimistic\("),
    ("/vercel/next.js", "proxy file convention export function", r"proxy"),
    ("/vercel/next.js", "generateStaticParams", r"generateStaticParams"),
    ("/nodejs/node", "fs readFile", r"readFile"),
    ("/python/cpython", "asyncio create_task", r"create_task|creating tasks"),
    ("/python/cpython", "pathlib Path read_text", r"read_text|Reading and writing"),
    ("/microsoft/TypeScript-Website", "satisfies operator", r"satisfies"),
    ("/golang/std", "http.HandleFunc", r"HandleFunc"),
    ("/docs.rs/tokio", "Function spawn", r"spawn"),
    ("/fastapi/fastapi", "Depends dependency injection", r"Depends|Dependency"),
    ("/vuejs/docs", "defineProps", r"defineProps"),
    ("/sveltejs/svelte", "$state rune", r"\$state|\bstate\b"),
    ("/django/django", "QuerySet filter", r"filter"),
    ("/rust-lang/book", "Vec push", r"push|Vec"),
    ("/expressjs/expressjs.com", "app.use middleware", r"app\.use|middleware"),
]


def main():
    catalog = mod.load_catalog()
    packs = {}
    hit1 = hitn = 0
    for lib_id, q, want in CASES:
        lib, _ = mod.find_library(catalog, lib_id)
        if lib_id not in packs:
            packs[lib_id] = mod.load_pack(lib)
        top, quality = mod.run_search(packs[lib_id]["sections"], q, None, 5)
        titles = [mod.clean_title(s.get("title")) for s in top]
        idx = next((i for i, t in enumerate(titles) if re.search(want, t, re.I)), None)
        if idx == 0:
            hit1 += 1
        if idx is not None:
            hitn += 1
        mark = "PASS" if idx == 0 else f"  #{idx + 1}" if idx is not None else "  --"
        print(f"{mark}  {lib_id:<32} {q:<38} {(titles[0] if titles else '(none)')[:60]}")
    ok = len(CASES)
    print(f"\ntop-1: {hit1}/{ok} ({round(hit1 / ok * 100)}%)   top-5: {hitn}/{ok}")
    return 1 if hit1 < 13 or hitn < 14 else 0


if __name__ == "__main__":
    sys.exit(main())
