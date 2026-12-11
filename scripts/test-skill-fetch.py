#!/usr/bin/env python3
"""Local test: the skill and CLI make no API requests (CDN is the only source).

A loopback mock server counts every request. Checks: CLI data commands are
removed, a dead CDN is a hard error with zero requests anywhere else,
`editio setup` installs SKILL.md + editio_search.py and removes the stale
editio_fetch.py of older installs, and SKILL.md carries no API template.
No network needed beyond loopback.
Usage: python3 scripts/test-skill-fetch.py
"""
import base64
import gzip
import hashlib
import json
import os
import re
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


class GoodHandler(BaseHTTPRequestHandler):
    # Serves one catalog + signature + pack; PACK_BYTES swapped to tamper.
    CATALOG = b"{}"
    SIG_BYTES = b""
    PACK_BYTES = b""

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path == "/catalog.json":
            body = self.CATALOG
        elif self.path == "/catalog.json.sig":
            body = self.SIG_BYTES
        else:
            body = self.PACK_BYTES
        self.send_response(200)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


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

    # Catalog signing test key: generated per run, patched into a COPY of
    # the client script (production constants stay untouched). Every
    # catalog served below is signed with it unless a check says otherwise.
    openssl = shutil.which("openssl")
    assert openssl, "openssl is required for the catalog-signing test key"
    sign_priv = Path(tmp) / "test-signing-key.pem"
    subprocess.run([openssl, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048",
                    "-out", str(sign_priv)], check=True, capture_output=True)
    _mod = subprocess.run([openssl, "rsa", "-in", str(sign_priv), "-modulus", "-noout"],
                          check=True, capture_output=True, text=True).stdout
    _n_hex = _mod.strip().split("=", 1)[1].lower()
    _txt = subprocess.run([openssl, "rsa", "-in", str(sign_priv), "-pubout", "-text", "-noout"],
                          check=True, capture_output=True, text=True).stdout
    _e = int(re.search(r"Exponent: (\d+)", _txt).group(1))
    _src = SEARCH.read_text(encoding="utf-8")
    _src = re.sub(r'CATALOG_PUBKEY_N_HEX = "[0-9a-f]+"', f'CATALOG_PUBKEY_N_HEX = "{_n_hex}"', _src)
    _src = re.sub(r"CATALOG_PUBKEY_E = \d+", f"CATALOG_PUBKEY_E = {_e}", _src)
    SEARCH_TEST = Path(tmp) / "editio_search_test.py"
    SEARCH_TEST.write_text(_src, encoding="utf-8")

    def set_catalog(data):
        if not isinstance(data, (bytes, bytearray)):
            data = json.dumps(data).encode()
        GoodHandler.CATALOG = bytes(data)
        _cf = Path(tmp) / "catalog-to-sign.json"
        _sf = Path(tmp) / "catalog.sig.bin"
        _cf.write_bytes(bytes(data))
        subprocess.run([openssl, "dgst", "-sha256", "-sign", str(sign_priv), "-out", str(_sf), str(_cf)],
                       check=True, capture_output=True)
        GoodHandler.SIG_BYTES = base64.b64encode(_sf.read_bytes())

    dead_cdn = {**env, "EDITIO_CDN": "http://127.0.0.1:9"}
    rc, out, err = run([py, str(SEARCH_TEST), "resolve", "next.js"], dead_cdn)
    check("CDN down: hard error, zero API requests (even with old fallback env)",
          rc != 0 and "CDN unreachable" in err and not HITS, out + err)
    rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"], dead_cdn)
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
              and "editio_search.py" in skill.read_text(encoding="utf-8"))
        check("setup installs SKILL.md + scripts/editio_search.py", ok, err)
        check("setup removes stale editio_fetch.py", not stale.exists())
    else:
        print("SKIP  CLI checks (node not found)")

    # Pack integrity: sha256 in catalog must match the downloaded pack bytes.
    good_pack = gzip.compress(json.dumps({
        "library_id": "/vercel/next.js", "version": "15.0.0",
        "sections": [{"title": "proxy", "heading_path": "proxy", "page": "proxy.md",
                      "anchor": "proxy", "lang": "ts", "kind": "code",
                      "content": "proxy middleware handler"}],
    }).encode())
    GoodHandler.PACK_BYTES = good_pack
    set_catalog({"libraries": [{
        "id": "/vercel/next.js", "name": "Next.js", "aliases": [],
        "versions": [{"version": "15.0.0", "chunk_count": 1}],
        "pack": "packs/abc1234567.gz",
        "pack_sha256": hashlib.sha256(good_pack).hexdigest(),
    }]})
    good_server = ThreadingHTTPServer(("127.0.0.1", 0), GoodHandler)
    threading.Thread(target=good_server.serve_forever, daemon=True).start()
    good_cdn = f"http://127.0.0.1:{good_server.server_address[1]}"
    for label, pack_bytes, want_ok in (
        ("intact pack passes sha256 check", good_pack, True),
        ("tampered pack rejected by sha256 check", gzip.compress(b'{"version":"0.0.0","sections":[]}'), False),
    ):
        GoodHandler.PACK_BYTES = pack_bytes
        home2 = tempfile.mkdtemp(prefix="editio-skill-test2-")
        rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"],
                           {**env, "HOME": home2, "EDITIO_CDN": good_cdn})
        check(label, (rc == 0 and "proxy" in out) if want_ok else (rc != 0 and "integrity" in err), out + err)
        shutil.rmtree(home2, ignore_errors=True)

    # Corrupt cached pack (hash mismatch): evicted + refetched once instead
    # of failing every call until catalog TTL expiry. Catalog here is the
    # initial signed + hashed one (unchanged since the loop above).
    GoodHandler.PACK_BYTES = good_pack
    home3 = tempfile.mkdtemp(prefix="editio-skill-test3-")
    cache = Path(home3) / ".editio" / "cdn" / "packs" / "abc1234567.gz"
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(b"corrupt-not-gzip")
    rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"],
                       {**env, "HOME": home3, "EDITIO_CDN": good_cdn})
    check("corrupt cached pack evicted + refetched",
          rc == 0 and "proxy" in out and cache.read_bytes() == good_pack, out + err)
    shutil.rmtree(home3, ignore_errors=True)

    # Fail closed: a signed catalog entry WITHOUT pack_sha256 is refused.
    catalog = json.loads(GoodHandler.CATALOG)
    del catalog["libraries"][0]["pack_sha256"]
    set_catalog(catalog)
    GoodHandler.PACK_BYTES = good_pack
    homeH = tempfile.mkdtemp(prefix="editio-skill-testH-")
    rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"],
                       {**env, "HOME": homeH, "EDITIO_CDN": good_cdn})
    check("hashless pack entry rejected (fail closed)",
          rc != 0 and "integrity" in err, out + err)
    shutil.rmtree(homeH, ignore_errors=True)
    catalog["libraries"][0]["pack_sha256"] = hashlib.sha256(good_pack).hexdigest()
    set_catalog(catalog)

    # Fail closed: catalog bytes mutated after signing are refused.
    GoodHandler.CATALOG = GoodHandler.CATALOG + b" "
    homeS = tempfile.mkdtemp(prefix="editio-skill-testS-")
    rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"],
                       {**env, "HOME": homeS, "EDITIO_CDN": good_cdn})
    check("tampered catalog signature rejected",
          rc != 0 and "CDN unreachable" in err, out + err)
    shutil.rmtree(homeS, ignore_errors=True)
    set_catalog(catalog)

    # Fresh corrupt pack whose hash MATCHES the catalog: distinct corrupt
    # error (decode stage), never cached.
    GoodHandler.PACK_BYTES = b"corrupt-not-gzip"
    catalog = json.loads(GoodHandler.CATALOG)
    catalog["libraries"][0]["pack_sha256"] = hashlib.sha256(b"corrupt-not-gzip").hexdigest()
    set_catalog(catalog)
    home4 = tempfile.mkdtemp(prefix="editio-skill-test4-")
    rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"],
                       {**env, "HOME": home4, "EDITIO_CDN": good_cdn})
    cache4 = Path(home4) / ".editio" / "cdn" / "packs" / "abc1234567.gz"
    check("corrupt fresh pack: distinct error, not cached",
          rc != 0 and "corrupt" in err and "CDN unreachable" not in err and not cache4.exists(), out + err)
    shutil.rmtree(home4, ignore_errors=True)

    # Token bound: huge sections + --limit 9999 stay inside the char budget
    # (editio_search.py clamps limit to 10; MAX_TOTAL_CHARS=7000, per-section 1400).
    big_pack = gzip.compress(json.dumps({
        "library_id": "/vercel/next.js", "version": "15.0.0",
        "sections": [{"title": f"proxy {i}", "heading_path": "proxy", "page": "proxy.md",
                      "anchor": f"proxy-{i}", "lang": "ts", "kind": "code",
                      "source_url": f"https://example.com/docs/{i}/proxy",
                      "content": "proxy handler " + "word " * 1500} for i in range(12)],
    }).encode())
    GoodHandler.PACK_BYTES = big_pack
    catalog = json.loads(GoodHandler.CATALOG)
    catalog["libraries"][0]["pack_sha256"] = hashlib.sha256(big_pack).hexdigest()
    set_catalog(catalog)
    home5 = tempfile.mkdtemp(prefix="editio-skill-test5-")
    rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy", "--limit", "9999"],
                       {**env, "HOME": home5, "EDITIO_CDN": good_cdn})
    try:
        _parsed = json.loads(out)
        secs = _parsed.get("sections", [])
        url_base = _parsed.get("url_base", "")
        total_content = sum(len(s.get("content", "")) for s in secs)
    except Exception:
        secs, total_content, url_base = [], 10 ** 9, ""
    check("docs output capped: <=10 sections, content <=7000 chars (--limit 9999), lean keys, lossless url",
          rc == 0 and 0 < len(secs) <= 10 and total_content <= 7050
          and all(set(s) <= {"title", "anchor", "url", "content", "truncated"} for s in secs)
          and url_base == "https://example.com/docs/"
          and all((url_base + s.get("url", "")).startswith("https://example.com/docs/")
                  and (url_base + s.get("url", "")).endswith("/proxy") for s in secs),
          out[:200] + err)
    shutil.rmtree(home5, ignore_errors=True)

    # Match-window: a term deep in a long section is surfaced within the cap.
    win_pack = gzip.compress(json.dumps({
        "library_id": "/vercel/next.js", "version": "15.0.0",
        "sections": [{"title": "proxy", "heading_path": "proxy", "page": "proxy.md",
                      "anchor": "proxy", "lang": "ts", "kind": "code",
                      "content": "filler sentence here. " * 200 + "proxy needle marker " + "tail word " * 400}],
    }).encode())
    GoodHandler.PACK_BYTES = win_pack
    catalog = json.loads(GoodHandler.CATALOG)
    catalog["libraries"][0]["pack_sha256"] = hashlib.sha256(win_pack).hexdigest()
    set_catalog(catalog)
    home9 = tempfile.mkdtemp(prefix="editio-skill-test9-")
    rc, out, err = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"],
                       {**env, "HOME": home9, "EDITIO_CDN": good_cdn})
    try:
        wsecs = json.loads(out).get("sections", [])
    except Exception:
        wsecs = []
    check("match-window: deep term surfaced within section cap",
          rc == 0 and len(wsecs) == 1 and "needle" in wsecs[0].get("content", "")
          and wsecs[0].get("truncated") is True and len(wsecs[0]["content"]) <= 1400, out[:200] + err)
    shutil.rmtree(home9, ignore_errors=True)

    # Multi-version pack: versions[] entries are selected by --version with
    # exact -> minor -> major -> latest (same rules as the Worker API).
    def _sec(marker):
        return {"title": "proxy", "heading_path": "proxy", "page": "proxy.md",
                "anchor": "proxy", "lang": "ts", "kind": "code",
                "content": f"proxy handler {marker}"}

    mv_pack = gzip.compress(json.dumps({
        "library_id": "/vercel/next.js", "version": "16.0.0",
        "sections": [_sec("latestmajor")],
        "versions": [
            {"version": "16.0.0", "sections": [_sec("latestmajor")]},
            {"version": "15.5.0", "sections": [_sec("oldmajor")]},
        ],
    }).encode())
    GoodHandler.PACK_BYTES = mv_pack
    catalog = json.loads(GoodHandler.CATALOG)
    catalog["libraries"][0]["pack_sha256"] = hashlib.sha256(mv_pack).hexdigest()
    catalog["libraries"][0]["versions"] = [{"version": "16.0.0"}, {"version": "15.5.0"}]
    set_catalog(catalog)

    def docs_json(*extra):
        home6 = tempfile.mkdtemp(prefix="editio-skill-test6-")
        try:
            rc2, out2, err2 = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy", *extra],
                                  {**env, "HOME": home6, "EDITIO_CDN": good_cdn})
            return rc2, json.loads(out2) if rc2 == 0 or out2.strip().startswith("{") else {}, err2
        finally:
            shutil.rmtree(home6, ignore_errors=True)

    rc, data, err = docs_json("--version", "15.5.0", "--strict-version")
    check("multi-version pack: --version 15.5.0 serves exact old major",
          rc == 0 and data.get("served_version") == "15.5.0" and data.get("match") == "exact"
          and "oldmajor" in str(data.get("sections")), str(data)[:200] + err)
    rc, data, err = docs_json("--version", "15.5.9")
    check("multi-version pack: --version 15.5.9 falls back to minor 15.5.0",
          rc == 0 and data.get("served_version") == "15.5.0" and data.get("match") == "minor",
          str(data)[:200] + err)
    rc, data, err = docs_json("--version", "99.0.0", "--strict-version")
    check("multi-version pack: --strict-version refuses unmatched major",
          rc != 0, str(data)[:200] + err)
    rc, data, err = docs_json()
    check("multi-version pack: versionless docs serve latest",
          rc == 0 and data.get("served_version") == "16.0.0" and data.get("match") == "latest",
          str(data)[:200] + err)

    # Catalog miss: indexed=false + suggestions key (registries disabled here
    # for offline determinism; live suggestion quality is checked manually).
    home7 = tempfile.mkdtemp(prefix="editio-skill-test7-")
    rc, out, err = run([py, str(SEARCH_TEST), "resolve", "definitely-not-indexed-xyz"],
                       {**env, "HOME": home7, "EDITIO_CDN": good_cdn, "EDITIO_REGISTRY_SUGGESTIONS": "0"})
    try:
        miss = json.loads(out)
    except Exception:
        miss = {}
    check("resolve miss: indexed=false with suggestions field, no dead end",
          rc == 0 and miss.get("indexed") is False and miss.get("libraries") == [] and "suggestions" in miss,
          out[:200] + err)
    shutil.rmtree(home7, ignore_errors=True)

    # Docs call budget: EDITIO_MAX_DOCS_PER_HOUR=1 → 2nd served docs call refused.
    home8 = tempfile.mkdtemp(prefix="editio-skill-test8-")
    budget_env = {**env, "HOME": home8, "EDITIO_CDN": good_cdn, "EDITIO_MAX_DOCS_PER_HOUR": "1"}
    rc1, out1, err1 = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"], budget_env)
    rc2, out2, err2 = run([py, str(SEARCH_TEST), "docs", "/vercel/next.js", "proxy"], budget_env)
    check("docs budget: 2nd served call refused at EDITIO_MAX_DOCS_PER_HOUR=1",
          rc1 == 0 and rc2 != 0 and "budget" in err2, out1 + err1 + out2 + err2)
    shutil.rmtree(home8, ignore_errors=True)
    good_server.shutdown()

    server.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{sum(checks)}/{len(checks)} checks passed")
    sys.exit(0 if all(checks) else 1)


if __name__ == "__main__":
    main()
