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
# Hermetic: temp HOME (usage.json budget state) + local docs budget disabled
# for tests (AGENTS.md), else the real ~/.editio state can fail this run.
os.environ["HOME"] = tempfile.mkdtemp(prefix="editio-version-test-")
os.environ["EDITIO_MAX_DOCS_PER_HOUR"] = "0"
spec = importlib.util.spec_from_file_location(
    "editio_search", ROOT / "cli/skills/editio/scripts/editio_search.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
REAL_FIND_LIBRARY = mod.find_library  # docs_out below stubs mod.find_library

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

# JS lockfiles without an install: exact version, not the package.json range.
PKG = '{"dependencies": {"next": "^15.0.0"}}'
PNPM9 = """lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@evil/next':
        specifier: ^1.0.0
        version: 1.0.0
  apps/old:
    dependencies:
      next:
        specifier: ^14.0.0
        version: 14.2.3(react@18.3.1)
  apps/web:
    dependencies:
      next:
        specifier: ^15.0.0
        version: 15.3.4(react@19.0.0)
packages:
  next@15.3.4:
    resolution: {integrity: x}
"""
NEXTP = {**NEXT, "package": "next", "package_type": "npm"}
check("pnpm-lock v9 workspace of cwd", {".git/HEAD": "x", "pnpm-lock.yaml": PNPM9},
      NEXTP, ("15.3.4", "pnpm-lock.yaml", True), cwd_rel="apps/web/src")
check("pnpm-lock v9 other workspace", {".git/HEAD": "x", "pnpm-lock.yaml": PNPM9},
      NEXTP, ("14.2.3", "pnpm-lock.yaml", True), cwd_rel="apps/old")
check("pnpm-lock root, versions differ", {"pnpm-lock.yaml": PNPM9}, NEXTP, (None, None, False))
check("pnpm-lock v5 inline",
      {"pnpm-lock.yaml": "lockfileVersion: 5.4\nspecifiers:\n  next: ^15.0.0\ndependencies:\n  next: 15.3.4_react@19.0.0\n"},
      NEXTP, ("15.3.4", "pnpm-lock.yaml", True))
check("pnpm-lock v6 no importers",
      {"pnpm-lock.yaml": "dependencies:\n  next:\n    specifier: ^15.0.0\n    version: 15.3.4(react@19.0.0)\n"},
      NEXTP, ("15.3.4", "pnpm-lock.yaml", True))
check("yarn classic",
      {"package.json": PKG, "yarn.lock": '# yarn lockfile v1\n\nnext@^15.0.0:\n  version "15.3.4"\n'},
      NEXT, ("15.3.4", "yarn.lock", True))
check("yarn two versions -> declared range",
      {"package.json": PKG, "yarn.lock": 'next@^14.0.0:\n  version "14.2.3"\n\n"next@^15.0.0", next@^15.1.0:\n  version "15.3.4"\n'},
      NEXT, ("15.3.4", "yarn.lock", True))
check("yarn berry scoped",
      {"yarn.lock": '__metadata:\n  version: 8\n\n"@tanstack/react-query@npm:^5.62.0":\n  version: 5.62.7\n  resolution: "@tanstack/react-query@npm:5.62.7"\n'},
      {"id": "/TanStack/query", "name": "TanStack Query", "package": "@tanstack/react-query"},
      ("5.62.7", "yarn.lock", True))
check("bun.lock",
      {"package.json": PKG, "bun.lock": '{\n  "packages": {\n    "old/next": ["next@14.0.0", "", {}, "x"],\n    "next": ["next@15.3.4", "", {}, "x"],\n  }\n}\n'},
      NEXT, ("15.3.4", "bun.lock", True))
check("bun.lock on one line",
      {"bun.lock": '{"packages":{"next":["next@15.3.4","",{},"x"]}}'}, NEXT, ("15.3.4", "bun.lock", True))
check("npm workspaces: own copy wins",
      {"package-lock.json": '{"packages": {"apps/old/node_modules/next": {"version": "14.2.3"}, "node_modules/next": {"version": "15.3.4"}}}'},
      NEXT, ("14.2.3", "package-lock.json", True), cwd_rel="apps/old")
check("npm workspaces: root copy otherwise",
      {"package-lock.json": '{"packages": {"apps/old/node_modules/next": {"version": "14.2.3"}, "node_modules/next": {"version": "15.3.4"}}}'},
      NEXT, ("15.3.4", "package-lock.json", True), cwd_rel="apps/web")

# pnpm catalogs, monorepo roots, extras, non-version specifiers.
check("pnpm catalog:",
      {".git/HEAD": "x", "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\ncatalog:\n  next: ^15.3.4 # pin\n",
       "apps/web/package.json": '{"dependencies": {"next": "catalog:"}}'},
      NEXT, ("15.3.4", "package.json", False), cwd_rel="apps/web")
check("pnpm named catalog, from root",
      {"pnpm-workspace.yaml": "packages:\n  - apps/*\ncatalogs:\n  old:\n    next: 14.2.3\n  new:\n    next: 15.3.4\n",
       "apps/web/package.json": '{"dependencies": {"next": "catalog:old"}}'},
      NEXT, ("14.2.3", "apps/web/package.json", False))
check("monorepo root, one version",
      {"package.json": '{"workspaces": ["apps/*"]}', "apps/web/package.json": PKG},
      NEXT, ("15.0.0", "apps/web/package.json", False))
check("monorepo root, versions differ",
      {"package.json": '{"workspaces": ["apps/*"]}', "apps/web/package.json": PKG,
       "apps/old/package.json": '{"dependencies": {"next": "14.2.3"}}'},
      NEXT, (None, "apps/old=14.2.3, apps/web=15.0.0", False))
check("workspace glob cannot leave root",
      {"in/package.json": '{"workspaces": ["../out/*"]}', "out/a/package.json": PKG},
      NEXT, (None, None, False), cwd_rel="in")
check("file: path digits are not a version",
      {"package.json": '{"dependencies": {"next": "file:../next-2"}}'}, NEXT, (None, None, False))
FASTAPI = {"id": "/fastapi/fastapi", "name": "FastAPI", "aliases": ["fastapi"]}
check("requirements extras", {"requirements.txt": "fastapi[standard]==0.110.0\n"},
      FASTAPI, ("0.110.0", "requirements.txt", False))

# TOML files on Python < 3.11 (no tomllib; e.g. macOS /usr/bin/python3 3.9):
# run every case with the native parser and with the fallback.
MISSING = object()
real_tomllib = sys.modules.get("tomllib", MISSING)
for mode in ("native", "fallback"):
    if mode == "fallback":
        sys.modules["tomllib"] = None  # makes `import tomllib` raise ImportError
    check(f"{mode}: uv.lock multi-line arrays",
          {"uv.lock": 'version = 1\n\n[[package]]\nname = "anyio"\nversion = "4.0.0"\ndependencies = [\n  { name = "idna" }, # ]\n]\n\n[[package]]\nname = "fastapi"\nversion = "0.110.2"\n'},
          FASTAPI, ("0.110.2", "uv.lock", True))
    check(f"{mode}: pyproject extras, comments",
          {"pyproject.toml": '[project]\ndescription = """\n[tool.x]\nfastapi = "9"\n"""\ndependencies = [\n  "httpx2>=1", # fastapi 9\n  "fastapi[s3]>=0.110", \n]\n'},
          FASTAPI, ("0.110", "pyproject.toml", False))
    check(f"{mode}: poetry inline table",
          {"pyproject.toml": '[tool.poetry.dependencies]\nfastapi = { extras = ["all"], version = "^0.110.1" }\n'},
          FASTAPI, ("0.110.1", "pyproject.toml", False))
    for label, body in (
        ("inline", '[dependencies]\ntokio = { version = "1.38", features = ["full"] }\n'),
        ("table", '[dependencies.tokio]\nfeatures = ["full"]\nversion = "1.38"\n'),
        ("target", "[target.'cfg(unix)'.dependencies]\ntokio = \"1.38\"\n"),
        ("dotted", '[workspace.dependencies]\ntokio.version = "1.38"\n'),
    ):
        check(f"{mode}: Cargo {label}", {"Cargo.toml": body},
              {"id": "/docs.rs/tokio", "name": "Tokio", "aliases": ["tokio"]},
              ("1.38", "Cargo.toml", False))
if real_tomllib is MISSING:
    sys.modules.pop("tomllib", None)
else:
    sys.modules["tomllib"] = real_tomllib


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
# No known project version must be visible; an explicit "latest" is a choice.
check_eq("unknown version warns", "version unknown" in (docs_out({}, None).get("warning") or ""), True)
check_eq("explicit latest: no warning", "warning" in docs_out({}, "latest"), False)
o = docs_out({}, "4.173.0")
check_eq("no upstream -> fields omitted", "upstream_latest" in o, False)

# ---------------------------------------------------------------------------
# Guarantee: correct place + correct version (regression tests).
# Wrong place: a canonical npm package must not let other scopes (or the
# bare last segment) claim its version; an exact lockfile anywhere up to
# the .git root beats a nearer manifest range; no-.git walks stop at $HOME.
TQ = {"id": "/TanStack/query", "name": "TanStack Query",
      "aliases": ["react query"], "package": "@tanstack/react-query",
      "package_type": "npm"}
check("wrong scope @evil/react-query ignored",
      {"package.json": '{"dependencies": {"@evil/react-query": "^9.9.9"}}'},
      TQ, (None, None, False))
TYPES_LOCK = {"package-lock.json": '{"packages": {"node_modules/@types/react": {"version": "18.3.12"}, "node_modules/react": {"version": "18.2.0"}}}'}
check("@types/react is not react", TYPES_LOCK,
      {"id": "/reactjs/react.dev", "name": "React", "package": "react", "package_type": "npm"},
      ("18.2.0", "package-lock.json", True))
check("@types/react is not react (old catalog)", TYPES_LOCK,
      {"id": "/reactjs/react.dev", "name": "React"}, ("18.2.0", "package-lock.json", True))
check("wrong scope @evil/query ignored",
      {"package.json": '{"dependencies": {"@evil/query": "^9.9.9"}}'},
      TQ, (None, None, False))
check("root lock beats child range (same repo)",
      {".git/HEAD": "x",
       "package-lock.json": '{"packages": {"node_modules/next": {"version": "15.3.4"}}}',
       "sub/package.json": '{"dependencies": {"next": "^15.0.0"}}'},
      NEXT, ("15.3.4", "package-lock.json", True), cwd_rel="sub")


def check_home_bound():
    global fails, total
    total += 1
    with tempfile.TemporaryDirectory() as d:
        home = Path(d) / "home"
        home.mkdir(parents=True)
        (home / "package.json").write_text('{"dependencies": {"next": "^15.0.0"}}')
        cwd = home / "proj" / "a" / "b"
        cwd.mkdir(parents=True)
        oldcwd, oldhome = os.getcwd(), os.environ.get("HOME")
        os.environ["HOME"] = str(home)
        os.chdir(cwd)
        try:
            got = mod.detect_manifest_version(NEXT)
        finally:
            os.chdir(oldcwd)
            if oldhome is None:
                os.environ.pop("HOME", None)
            else:
                os.environ["HOME"] = oldhome
    want = (None, None, False)
    ok = got == want
    fails += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'}  {'no-.git walk stops at $HOME':<34} got={got} want={want}")


check_home_bound()

# Correct version: partial/range requests resolve by their own precision;
# 'latest' fallback is the max version, never entries[0] by position.
PACK = {"versions": [{"version": v} for v in
                     ("15.0.1", "16.1.0", "15.3.9", "15.5.2", "14.2.0")]}
for req, want in [("15", ("15.5.2", "major")), ("15.3", ("15.3.9", "minor")),
                  ("15.3.0", ("15.3.9", "minor")), ("^15.3.0", ("15.3.9", "minor")),
                  (">=15.3.0", ("15.3.9", "minor")), ("v15.3.9", ("15.3.9", "exact")),
                  (None, ("16.1.0", "latest")), ("latest", ("16.1.0", "latest")),
                  ("9.9.9", ("16.1.0", "latest"))]:
    e, match = mod.choose_version_entry(PACK, req)
    check_eq(f"choose {req!r}", (e["version"], match), want)
snap = {"versions": [{"version": "snapshot-abc"}, {"version": "1.2.3"}]}
e, match = mod.choose_version_entry(snap, "snapshot-abc")
check_eq("choose snapshot exact", (e["version"], match), ("snapshot-abc", "exact"))

# Correct place: primary identity (name/id) outranks alias claims from other
# libraries (real-catalog shape: NestJS claims aliases node/typescript).
mod.find_library = REAL_FIND_LIBRARY  # undo the docs_out stub above
REALISH = {"libraries": [
    {"id": "/nestjs/docs.nestjs.com", "name": "NestJS", "popularity": 63,
     "aliases": ["decorators", "nest", "nestjs", "node", "typescript"]},
    {"id": "/nodejs/node", "name": "Node.js", "popularity": 96,
     "aliases": ["node api", "node.js", "npm"]},
    {"id": "/microsoft/TypeScript-Website", "name": "TypeScript", "popularity": 100,
     "aliases": ["ts"]},
    {"id": "/reactjs/react.dev", "name": "React", "popularity": 98, "aliases": ["hooks"]},
    {"id": "/facebook/react-native-website", "name": "React Native", "popularity": 65,
     "aliases": ["react", "react native"]},
]}
for needle, want_id in [("node", "/nodejs/node"), ("typescript", "/microsoft/TypeScript-Website"),
                        ("react", "/reactjs/react.dev"), ("nest", "/nestjs/docs.nestjs.com")]:
    lib, _ = mod.find_library(REALISH, needle)
    check_eq(f"find {needle!r}", lib["id"] if lib else None, want_id)


# Ambiguous fuzzy name: docs must refuse (listing candidates) instead of
# silently searching the top hit; an exact id still serves.
def fresh_mod():
    s = importlib.util.spec_from_file_location("editio_search2", ROOT / "cli/skills/editio/scripts/editio_search.py")
    m2 = importlib.util.module_from_spec(s)
    s.loader.exec_module(m2)
    return m2


def docs_call(m2, needle):
    import contextlib
    import io
    import json as _json
    cat = {"libraries": [
        {"id": "/a/foo", "name": "Foo", "popularity": 50, "aliases": ["foo-a"]},
        {"id": "/b/foo", "name": "Foo", "popularity": 50, "aliases": ["foo-b"]},
    ]}
    m2.load_catalog = lambda force=False: cat
    m2.load_pack = lambda l: {"version": "1.0.0", "sections": []}
    buf = io.StringIO()
    code = None
    with contextlib.redirect_stdout(buf):
        try:
            m2.cmd_docs(needle, "q", None, None, 1)
        except SystemExit as ex:
            code = ex.code
    return code, _json.loads(buf.getvalue() or "{}")


m2 = fresh_mod()
code, out = docs_call(m2, "foo")
check_eq("ambiguous fuzzy refused", (code, out.get("ok"), "ambiguous" in (out.get("error") or ""),
                                     sorted(c["id"] for c in out.get("candidates", []))),
         (1, False, True, ["/a/foo", "/b/foo"]))
code, out = docs_call(m2, "/a/foo")
check_eq("exact id still serves", (code, out.get("ok"), out.get("library", {}).get("id")),
         (None, True, "/a/foo"))

print(f"\n{total - fails}/{total} checks passed")
sys.exit(1 if fails else 0)
