#!/usr/bin/env python3
"""editio API fetch with the CLI's on-disk cache (~/.editio/cache, 24h).

Cache file name/format intentionally mirror the legacy CLI cache so
pre-existing ~/.editio/cache entries remain usable. Usage:
  editio_fetch.py /v1/search libraryName=next.js
  editio_fetch.py /v1/docs libraryId=/vercel/next.js query='proxy middleware' limit=5
ponytail: stdlib only, no pruning/locking (same as the CLI cache).
"""
import hashlib
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DEFAULT_API = "https://editio-api.editio.workers.dev"
CONFIG_DIR = Path.home() / ".editio"
CACHE_DIR = CONFIG_DIR / "cache"
CACHE_TTL_MS = 86_400_000


def load_config():
    try:
        return json.loads((CONFIG_DIR / "config.json").read_text(encoding="utf-8"))
    except Exception:
        return {}


def norm(v):
    return re.sub(r"\s+", " ", str(v).strip().lower())


def cache_file_for(api, path, params):
    parts = [f"{k}={norm(v)}" for k, v in sorted(params.items()) if v not in (None, "")]
    key = hashlib.sha256("\n".join([api, path, *parts]).encode("utf-8")).hexdigest()
    return CACHE_DIR / f"{key}.json"


def read_cache(file):
    try:
        entry = json.loads(file.read_text(encoding="utf-8"))
        if entry["expires"] > int(time.time() * 1000):
            return entry["body"]
    except Exception:
        pass
    return None


def write_cache(file, body):
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = file.with_name(f"{file.name}.{os.getpid()}.tmp")
        tmp.write_text(
            json.dumps({"expires": int(time.time() * 1000) + CACHE_TTL_MS, "body": body}),
            encoding="utf-8",
        )
        tmp.replace(file)
    except Exception:
        pass


def ssl_context():
    ctx = ssl.create_default_context()
    # python.org macOS builds point openssl_cafile at a bundled cert.pem that
    # only exists after running "Install Certificates.command"; when it is
    # missing, fall back to the OS CA bundle instead of failing verification.
    paths = ssl.get_default_verify_paths()
    cafile = paths.cafile or paths.openssl_cafile
    if cafile and not Path(cafile).exists():
        for cand in ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt",
                     "/etc/pki/tls/certs/ca-bundle.crt", "/opt/homebrew/etc/openssl@3/cert.pem",
                     "/usr/local/etc/openssl@3/cert.pem"):
            if Path(cand).exists():
                ctx.load_verify_locations(cafile=cand)
                break
    return ctx


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(1)


def main(argv):
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # Windows consoles default to cp1252
    except Exception:
        pass
    if len(argv) < 2 or not argv[1].startswith("/"):
        print("usage: editio_fetch.py /v1/<endpoint> key=value ...", file=sys.stderr)
        return 2
    path = argv[1]
    params = {}
    for arg in argv[2:]:
        if "=" not in arg:
            fail(f"expected key=value, got: {arg}")
        k, v = arg.split("=", 1)
        params[k] = v
    params = {k: v for k, v in params.items() if v != ""}

    cfg = load_config()
    api = (os.environ.get("EDITIO_API") or cfg.get("api") or DEFAULT_API).rstrip("/")
    key = os.environ.get("EDITIO_API_KEY") or cfg.get("apiKey") or ""

    cache_file = None
    if not os.environ.get("EDITIO_NO_CACHE"):
        cache_file = cache_file_for(api, path, params)
        hit = read_cache(cache_file)
        if hit is not None:
            print(json.dumps(hit, ensure_ascii=False, indent=2))
            return 0

    url = api + path + ("?" + urllib.parse.urlencode(params) if params else "")
    # Custom UA: workers.dev returns 403/error 1010 for Python-urllib's default UA.
    req = urllib.request.Request(url, headers={"accept": "application/json", "user-agent": "editio-fetch/1.0"})
    if key:
        req.add_header("authorization", f"Bearer {key}")
    try:
        ctx = ssl_context() if url.startswith("https") else None
        with urllib.request.urlopen(req, timeout=20, context=ctx) as res:
            text = res.read().decode("utf-8")
            status = res.status
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        status = e.code
    except Exception as e:
        return fail(f"cannot reach {api}: {e}")
    try:
        body = json.loads(text)
    except Exception:
        return fail(f"non-JSON response ({status}): {text[:200]}")
    if status >= 400 or (isinstance(body, dict) and body.get("ok") is False):
        msg = (body.get("error") or {}).get("message") if isinstance(body, dict) else None
        return fail(msg or f"HTTP {status}")
    if cache_file:
        write_cache(cache_file, body)
    print(json.dumps(body, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
