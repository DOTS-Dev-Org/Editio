#!/usr/bin/env python3
"""Local test: the skill and CLI make no API requests (CDN is the only source).

A loopback mock server counts every request. Checks: CLI data commands are
removed, a dead CDN is a hard error with zero requests anywhere else,
`editio setup` installs SKILL.md + editio_search.py and removes the stale
editio_fetch.py of older installs, and SKILL.md carries no API template.
No network needed beyond loopback.
Usage: python3 scripts/test-skill-fetch.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SEARCH = ROOT / "cli/skills/editio/scripts/editio_search.py"
SKILL = ROOT / "cli/skills/editio/SKILL.md"
CLI = ROOT / "cli/bin/editio.mjs"
HITS = []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        HITS.append(self.path)
        self.send_response(500)
        self.end_headers()


def run(cmd, env):
    p = subprocess.run(cmd, capture_output=True, env=env, cwd=str(ROOT))
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    mock = f"http://127.0.0.1:{server.server_address[1]}"

    tmp = tempfile.mkdtemp(prefix="editio-skill-test-")
    # Old knobs pointed at the mock: none of them may cause a request now.
    env = {**os.environ, "HOME": tmp, "EDITIO_API": mock, "EDITIO_API_FALLBACK": "1"}
    env.pop("EDITIO_CDN", None)
    py = sys.executable
    checks = []

    def check(name, cond, extra=""):
        checks.append(cond)
        print(f"{'PASS' if cond else 'FAIL'}  {name} {extra if not cond else ''}")

    dead_cdn = {**env, "EDITIO_CDN": "http://127.0.0.1:9"}
    rc, out, err = run([py, str(SEARCH), "resolve", "next.js"], dead_cdn)
    check("CDN down: hard error, zero API requests (even with old fallback env)",
          rc != 0 and "CDN unreachable" in err and not HITS, out + err)
    rc, out, err = run([py, str(SEARCH), "docs", "/vercel/next.js", "proxy"], dead_cdn)
    check("docs with CDN down: hard error, zero API requests", rc != 0 and not HITS, out + err)

    text = SKILL.read_text(encoding="utf-8")
    check("SKILL.md has no API template / fallback", "{{API_BASE}}" not in text and "EDITIO_API_FALLBACK" not in text)
    check("editio_fetch.py removed from the skill", not (SEARCH.parent / "editio_fetch.py").exists())

    node = shutil.which("node")
    if node:
        rc, out, err = run([node, str(CLI), "library", "next.js"], env)
        check("CLI data commands removed, no request made", rc != 0 and "removed" in (out + err) and not HITS, out + err)

        stale = Path(tmp) / ".claude/skills/editio/scripts/editio_fetch.py"
        stale.parent.mkdir(parents=True, exist_ok=True)
        stale.write_text("# old install\n", encoding="utf-8")
        rc, out, err = run([node, str(CLI), "setup", "--target", "claude"], env)
        skill = Path(tmp) / ".claude/skills/editio/SKILL.md"
        search_script = Path(tmp) / ".claude/skills/editio/scripts/editio_search.py"
        ok = (rc == 0 and skill.exists() and search_script.exists()
              and "PYTHON_BIN" in skill.read_text(encoding="utf-8"))
        check("setup installs SKILL.md + scripts/editio_search.py", ok, err)
        check("setup removes stale editio_fetch.py", not stale.exists())
    else:
        print("SKIP  CLI checks (node not found)")

    server.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{sum(checks)}/{len(checks)} checks passed")
    sys.exit(0 if all(checks) else 1)


if __name__ == "__main__":
    main()
