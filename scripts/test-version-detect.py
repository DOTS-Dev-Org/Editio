#!/usr/bin/env python3
"""Unit test: manifest/lockfile version detection in editio_search.py (no network).

Usage: python3 scripts/test-version-detect.py
"""
import importlib.util
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "editio_search", ROOT / "cli/skills/editio/scripts/editio_search.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

fails = 0
total = 0


def check(label, files, lib, want, cwd_rel="."):
    global fails, total
    total += 1
    with tempfile.TemporaryDirectory() as d:
        for name, content in files.items():
            fp = Path(d) / name
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_text(content, encoding="utf-8")
        (Path(d) / cwd_rel).mkdir(parents=True, exist_ok=True)
        old = os.getcwd()
        os.chdir(Path(d) / cwd_rel)
        try:
            got = mod.detect_manifest_version(lib)
        finally:
            os.chdir(old)
    ok = got == want
    fails += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'}  {label:<34} got={got} want={want}")


NEXT = {"id": "/vercel/next.js", "name": "Next.js", "aliases": ["next"]}

check("package.json next ^15",
      {"package.json": '{"dependencies": {"next": "^15.3.0"}}'},
      NEXT,
      ("15.3.0", "package.json", False))
check("requirements.txt fastapi",
      {"requirements.txt": "fastapi>=0.115.0\nuvicorn==0.30.0\n"},
      {"id": "/fastapi/fastapi", "name": "FastAPI", "aliases": ["fastapi"]},
      ("0.115.0", "requirements.txt", False))
check("pyproject django",
      {"pyproject.toml": '[project]\nname = "x"\ndependencies = ["django>=5.1"]\n'},
      {"id": "/django/django", "name": "Django", "aliases": ["django"]},
      ("5.1", "pyproject.toml", False))
check("Cargo.toml serde",
      {"Cargo.toml": '[dependencies]\nserde = "1.0.210"\n'},
      {"id": "/serde-rs/serde", "name": "Serde", "aliases": ["serde"]},
      ("1.0.210", "Cargo.toml", False))
check("go.mod gin",
      {"go.mod": "module x\nrequire github.com/gin-gonic/gin v1.10.0\n"},
      {"id": "/gin-gonic/gin", "name": "Gin", "aliases": ["gin"]},
      ("1.10.0", "go.mod", False))
check("no manifest", {},
      NEXT,
      (None, None, False))
check("unrelated dep only",
      {"package.json": '{"dependencies": {"react": "^19.0.0"}}'},
      NEXT,
      (None, None, False))

# Lockfiles: exact version beats the manifest range in the same dir.
check("package-lock beats package.json",
      {"package.json": '{"dependencies": {"next": "^15.3.0"}}',
       "package-lock.json": '{"packages": {"": {}, "node_modules/next": {"version": "15.3.4"}}}'},
      NEXT,
      ("15.3.4", "package-lock.json", True))
check("package-lock v1 nested",
      {"package-lock.json": '{"dependencies": {"next": {"version": "15.1.0"}}}'},
      NEXT,
      ("15.1.0", "package-lock.json", True))
check("Cargo.lock beats Cargo.toml",
      {"Cargo.toml": '[dependencies]\nserde = "1.0"\n',
       "Cargo.lock": '[[package]]\nname = "serde"\nversion = "1.0.219"\n'},
      {"id": "/serde-rs/serde", "name": "Serde", "aliases": ["serde"]},
      ("1.0.219", "Cargo.lock", True))
check("poetry.lock beats pyproject",
      {"pyproject.toml": '[tool.poetry.dependencies]\ndjango = ">=5.1"\n',
       "poetry.lock": '[[package]]\nname = "django"\nversion = "5.2.1"\n'},
      {"id": "/django/django", "name": "Django", "aliases": ["django"]},
      ("5.2.1", "poetry.lock", True))
check("composer.lock exact",
      {"composer.json": '{"require": {"laravel/framework": "^11.0"}}',
       "composer.lock": '{"packages": [{"name": "laravel/framework", "version": "v11.44.0"}]}'},
      {"id": "/laravel/framework", "name": "Laravel", "aliases": ["laravel"]},
      ("11.44.0", "composer.lock", True))
check("Pipfile.lock exact",
      {"Pipfile.lock": '{"default": {"django": {"version": "==5.2.1"}}}'},
      {"id": "/django/django", "name": "Django", "aliases": ["django"]},
      ("5.2.1", "Pipfile.lock", True))

# Scoped npm: canonical catalog `package` matches exactly; without it the
# scoped last-segment vs normalized-alias ("react query" -> "react-query") fallback hits.
check("scoped canonical package",
      {"package.json": '{"dependencies": {"@tanstack/react-query": "^5.62.0"}}'},
      {"id": "/TanStack/query", "name": "TanStack Query",
       "aliases": ["react query", "tanstack"],
       "package": "@tanstack/react-query", "package_type": "npm"},
      ("5.62.0", "package.json", False))
check("scoped alias fallback (old catalog)",
      {"package.json": '{"dependencies": {"@tanstack/react-query": "^5.62.0"}}'},
      {"id": "/TanStack/query", "name": "TanStack Query",
       "aliases": ["react query", "tanstack"]},
      ("5.62.0", "package.json", False))
check("scoped in package-lock",
      {"package-lock.json": '{"packages": {"node_modules/@tanstack/react-query": {"version": "5.62.7"}}}'},
      {"id": "/TanStack/query", "name": "TanStack Query",
       "aliases": ["react query"], "package": "@tanstack/react-query"},
      ("5.62.7", "package-lock.json", True))

# Ancestors: walked to the .git root (no 6-dir cap), but not past it.
check("deep cwd finds git-root manifest",
      {".git/HEAD": "ref: refs/heads/main\n",
       "package.json": '{"dependencies": {"next": "^15.3.0"}}'},
      NEXT,
      ("15.3.0", "package.json", False),
      cwd_rel="a/b/c/d/e/f/g/h")
check("manifest above .git root ignored",
      {"package.json": '{"dependencies": {"next": "^15.3.0"}}',
       "inner/.git/HEAD": "ref: refs/heads/main\n"},
      NEXT,
      (None, None, False),
      cwd_rel="inner/a/b")

# Installed node_modules: exact resolved version when no lockfile is committed.
check("node_modules beats package.json",
      {"package.json": '{"devDependencies": {"next": "^15.3.0"}}',
       "node_modules/next/package.json": '{"version": "15.5.2"}'},
      NEXT,
      ("15.5.2", "node_modules/next", True))
check("scoped node_modules",
      {"package.json": '{"dependencies": {"@tanstack/react-query": "^5.62.0"}}',
       "node_modules/@tanstack/react-query/package.json": '{"version": "5.90.1"}'},
      {"id": "/TanStack/query", "name": "TanStack Query",
       "aliases": ["react query"], "package": "@tanstack/react-query"},
      ("5.90.1", "node_modules/@tanstack/react-query", True))
check("package-lock beats node_modules",
      {"package.json": '{"dependencies": {"next": "^15.3.0"}}',
       "package-lock.json": '{"packages": {"node_modules/next": {"version": "15.3.4"}}}',
       "node_modules/next/package.json": '{"version": "15.5.2"}'},
      NEXT,
      ("15.3.4", "package-lock.json", True))
check("undeclared node_modules ignored",
      {"node_modules/next/package.json": '{"version": "15.5.2"}'},
      NEXT,
      (None, None, False))


# upstream_latest / behind_upstream in docs output (catalog + pack stubbed).
def docs_out(lib_extra, version):
    import contextlib
    import io
    import json as _json
    lib = {"id": "/x/lib", "name": "Lib", "versions": [{"version": "snapshot-abc"}], **lib_extra}
    mod.load_catalog = lambda force=False: {"libraries": [lib]}
    mod.find_library = lambda cat, needle: (lib, None)
    mod.load_pack = lambda l: {"version": "snapshot-abc", "sections": []}
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        mod.cmd_docs("/x/lib", "q", version, None, 1)
    return _json.loads(buf.getvalue())


def check_eq(label, got, want):
    global fails, total
    total += 1
    ok = got == want
    fails += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'}  {label:<34} got={got} want={want}")


o = docs_out({"upstream_version": "4.173.1"}, "4.173.0")
check_eq("behind upstream", (o.get("upstream_latest"), o.get("behind_upstream")), ("4.173.1", True))
o = docs_out({"upstream_version": "4.173.1"}, "4.173.1")
check_eq("current with upstream", o.get("behind_upstream"), False)
o = docs_out({}, "4.173.0")
check_eq("no upstream -> fields omitted", "upstream_latest" in o, False)

print(f"\n{total - fails}/{total} checks passed")
sys.exit(1 if fails else 0)
