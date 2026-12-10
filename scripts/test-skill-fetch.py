#!/usr/bin/env python3
"""Local test for cli/skills/editio/scripts/editio_fetch.py + CLI cache sharing.

Spins a mock API on 127.0.0.1, runs the fetch script twice (second run must
be served from disk), checks the CLI data commands are removed (no API
request), expiry, EDITIO_NO_CACHE, error non-caching, and `editio setup`
copying the scripts. No network needed beyond loopback.
Usage: python3 scripts/test-skill-fetch.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent.parent
FETCH = ROOT / "cli/skills/editio/scripts/editio_fetch.py"
SEARCH = ROOT / "cli/skills/editio/scripts/editio_search.py"
CLI = ROOT / "cli/bin/editio.mjs"
COUNTS = {}
LAST_UA = {}
LOCK = threading.Lock()


def bump(path):
    with LOCK:
        COUNTS[path] = COUNTS.get(path, 0) + 1
        return COUNTS[path]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        u = urlparse(self.path)
        bump(u.path)
        LAST_UA["ua"] = self.headers.get("User-Agent", "")
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == "/v1/search":
            body = {"ok": True, "query": q.get("libraryName", ""),
                    "libraries": [{"id": "/vercel/next.js", "name": "Next.js", "latest_version": "16"}]}
            code = 200
        elif u.path == "/v1/versions":
            body = {"ok": False, "error": {"code": "library_not_found", "message": "unknown libraryId"}}
            code = 404
        else:
            body = {"ok": True, "note": "café ☕", "libraries": 109}
            code = 200
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.end_headers()
        self.wfile.write(data)


def run(cmd, env):
    p = subprocess.run(cmd, capture_output=True, env=env, cwd=str(ROOT))
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    api = f"http://127.0.0.1:{server.server_address[1]}"

    tmp = tempfile.mkdtemp(prefix="editio-fetch-test-")
    env = {**os.environ, "HOME": tmp, "EDITIO_API": api}
    env.pop("EDITIO_NO_CACHE", None)
    env.pop("EDITIO_API_KEY", None)
    env.pop("EDITIO_API_FALLBACK", None)
    env.pop("EDITIO_CDN", None)
    py = sys.executable
    checks = []

    def check(name, cond, extra=""):
        checks.append(cond)
        print(f"{'PASS' if cond else 'FAIL'}  {name} {extra if not cond else ''}")

    rc, out, err = run([py, str(FETCH), "/v1/search", "libraryName=next.js"], env)
    check("first fetch hits network", rc == 0 and COUNTS.get("/v1/search") == 1 and "/vercel/next.js" in out, err)
    check("custom User-Agent (workers.dev 1010 guard)", LAST_UA.get("ua", "").startswith("editio-fetch/"), LAST_UA.get("ua", ""))

    rc, out2, err = run([py, str(FETCH), "/v1/search", "libraryName= NEXT.JS "], env)
    check("normalized variant served from disk cache", rc == 0 and COUNTS.get("/v1/search") == 1 and out2 == out, err)

    node = shutil.which("node")
    if node:
        rc, out3, err = run([node, str(CLI), "library", "next.js"], env)
        check("CLI data commands removed, no API request made",
              rc != 0 and COUNTS.get("/v1/search") == 1 and "removed" in (out3 + err), out3 + err)
    else:
        print("SKIP  CLI removal check (node not found)")

    rc, out, err = run([py, str(FETCH), "/v1/stats"], env)
    check("unicode body round-trips (Windows-safe stdout)", rc == 0 and "café ☕" in out, err)

    cache_files = list((Path(tmp) / ".editio" / "cache").glob("*.json"))
    for f in cache_files:
        entry = json.loads(f.read_text(encoding="utf-8"))
        entry["expires"] = 1
        f.write_text(json.dumps(entry), encoding="utf-8")
    run([py, str(FETCH), "/v1/search", "libraryName=next.js"], env)
    check("expired entry refetches", COUNTS.get("/v1/search") == 2)

    run([py, str(FETCH), "/v1/search", "libraryName=next.js"], {**env, "EDITIO_NO_CACHE": "1"})
    check("EDITIO_NO_CACHE=1 bypasses cache", COUNTS.get("/v1/search") == 3)

    rc1, _, _ = run([py, str(FETCH), "/v1/versions", "libraryId=/nope"], env)
    rc2, _, _ = run([py, str(FETCH), "/v1/versions", "libraryId=/nope"], env)
    check("errors are not cached", rc1 != 0 and rc2 != 0 and COUNTS.get("/v1/versions") == 2)

    # CDN unreachable: default must NOT fall back to the (billed) API…
    before = COUNTS.get("/v1/search", 0)
    dead_cdn = {**env, "EDITIO_CDN": "http://127.0.0.1:9"}
    rc, out, err = run([py, str(SEARCH), "resolve", "next.js"], dead_cdn)
    check("CDN down + no opt-in: hard error, zero API requests",
          rc != 0 and "fallback is disabled" in err and COUNTS.get("/v1/search", 0) == before, out + err)

    # …but EDITIO_API_FALLBACK=1 opts back in.
    rc, out, err = run([py, str(SEARCH), "resolve", "next.js"], {**dead_cdn, "EDITIO_API_FALLBACK": "1"})
    check("EDITIO_API_FALLBACK=1 opts into the API fallback",
          rc == 0 and "/vercel/next.js" in out, err)

    if node:
        rc, out, err = run([node, str(CLI), "setup", "--target", "claude"], env)
        skill = Path(tmp) / ".claude/skills/editio/SKILL.md"
        script = Path(tmp) / ".claude/skills/editio/scripts/editio_fetch.py"
        search_script = Path(tmp) / ".claude/skills/editio/scripts/editio_search.py"
        ok = (rc == 0 and skill.exists() and script.exists() and search_script.exists()
              and "PYTHON_BIN" in skill.read_text(encoding="utf-8")
              and "editio_search.py" in skill.read_text(encoding="utf-8"))
        check("setup installs SKILL.md + scripts/editio_fetch.py + scripts/editio_search.py", ok, err)
    else:
        print("SKIP  setup copy (node not found)")

    server.shutdown()
    print(f"\n{sum(checks)}/{len(checks)} checks passed")
    return 0 if all(checks) else 1


if __name__ == "__main__":
    sys.exit(main())
