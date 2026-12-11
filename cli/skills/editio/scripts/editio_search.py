#!/usr/bin/env python3
"""Local search over CDN library packs (https://editiocdn.dots.net.tr).

The catalog and per-library packs are static files behind Cloudflare zone
cache, so resolving/searching costs no Worker or D1 invocation. Packs are
immutable (version in the filename) and cached under ~/.editio/cdn/ forever;
the catalog is refreshed hourly (and immediately on a miss). The CDN is the
primary data source, and this script deliberately stays CDN-only so local
use costs no D1 reads; a CDN
failure is a hard error and the agent falls back to official docs.
Packs may carry several indexed versions per library (`versions[]`);
`docs --version` selects among them with the same exact/minor/major/latest
rules as the Worker API.

Usage:
  editio_search.py resolve <library name>
  editio_search.py docs <libraryId> <query> [--version X] [--lang Y] [--limit N] [--strict-version]
  editio_search.py versions <libraryId>
Output shape mirrors the /v1/search, /v1/docs and /v1/versions JSON APIs.
Scoring/normalization are ports of worker/src/index.ts (simplified: local
IDF instead of FTS5 bm25). ponytail: keep in sync manually; upgrade path is a
shared spec + golden fixtures if rankings drift.
"""
import base64
import gzip
import hashlib
import io
import json
import marshal
import math
import os
import re
import sys
import time
from pathlib import Path

# ponytail: ssl/urllib.request imported lazily inside the network helpers —
# urllib.request alone costs ~17ms of startup and the warm path never needs it.

CDN_DEFAULT = "https://editiocdn.dots.net.tr"
CDN_DIR = Path.home() / ".editio" / "cdn"
# Catalog TTL is this client's own refresh policy (the CDN objects carry a
# shorter max-age — see scripts/upload-cdn.sh — which only bounds legacy
# pair skew at the edge). Packs are versioned/immutable, so a
# refreshed catalog can only point at new pack files, never at changed bytes
# under an old name. A resolve/docs miss forces one immediate refresh (see
# cmd_*), so newly added libraries are found even inside the TTL window.
CATALOG_TTL_S = 3600
MAX_SECTION_CHARS = 1400
MAX_TOTAL_CHARS = 7000
# A corrupt/hostile CDN response must not OOM or disk-fill the client.
# Live catalog/packs are a few MB each; caps are generous, not tight.
MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024
# Catalog trust root: RSA-2048 public key (n, e). build-cdn.mjs signs with
# the matching private key, which is held OUTSIDE the R2 publish credentials
# (RSA PKCS#1 v1.5 + SHA-256): primarily the embedded `_sig` field inside
# catalog.json itself (atomic — see _embedded_placeholder), legacy clients
# pair-verify against catalog.json.sig. A stolen R2 token alone cannot forge
# a catalog. Verification below is stdlib-only (pow). Rotation: embed the
# next key here first, roll clients out, then switch the signer.
CATALOG_PUBKEY_N_HEX = "981d0ad57d75ec79cb11014805b9a6542d57507900aa099f42caca9d45cf30fd4f4d2e1188ff87bfaf464c7cdf8239d3d3752436602e3b18a5926b49ee4db7cea0bdd59c92a8af96804371c8b1ae690a707ea060d760244e98c663ade4ba04b4b27cc946569356e91fbf89be32913dd7d27b81df2b363357a6ac10a2f5d5dc292e5ed42e49a3610635dbe19b09a7f67be5f864fc21faefc6b703b677fa9a3dea138d5af0d2251565dfbe5152718b8afe4fb96f6ab85f036ca0f60adefb039a0f4b3ef4bcd07dba8272982c3183efbc79c7de3b0d2fbd58149440ac58d4a4eecd7c04bad97c13313552f1ace06deb3d3a2b72907ba08e2222e6014610ef5f44b1"
CATALOG_PUBKEY_E = 65537

STOPWORDS = set(
    "a an the is are was were be been to of in on at for with and or how do does did can could should would i you my we it its this that these those what when where which from by as not but if then than there their".split()
)


def cfg():
    try:
        return json.loads((Path.home() / ".editio" / "config.json").read_text(encoding="utf-8"))
    except Exception:
        return {}


_SSL_CTX = None


def ssl_context():
    import ssl

    # Building a context loads the trust store; cache it process-wide.
    global _SSL_CTX
    if _SSL_CTX is not None:
        return _SSL_CTX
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
    _SSL_CTX = ctx
    return ctx


def cdn_base():
    return (os.environ.get("EDITIO_CDN") or cfg().get("cdn") or CDN_DEFAULT).rstrip("/")


def get_bytes(url, limit=MAX_DOWNLOAD_BYTES):
    import urllib.request

    req = urllib.request.Request(url, headers={"accept": "application/json", "user-agent": "editio-fetch/1.0"})
    ctx = ssl_context() if url.startswith("https") else None
    with urllib.request.urlopen(req, timeout=30, context=ctx) as res:
        data = res.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"response too large (> {limit} bytes): {url}")
    return data


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(1)


CDN_DOWN = "CDN unreachable (check https://editiocdn.dots.net.tr/catalog.json or EDITIO_CDN); fall back to the official docs"


_SHA256_DER_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


def _rsa_verify_sha256(sig_bytes, msg):
    """RSA PKCS#1 v1.5 + SHA-256 verify with the embedded catalog key."""
    try:
        n = int(CATALOG_PUBKEY_N_HEX, 16)
        k = (n.bit_length() + 7) // 8
        if len(sig_bytes) != k:
            return False
        em = pow(int.from_bytes(sig_bytes, "big"), CATALOG_PUBKEY_E, n).to_bytes(k, "big")
        if em[0] != 0 or em[1] != 1:
            return False
        sep = em.find(b"\x00", 2)
        if sep < 10 or any(b != 0xFF for b in em[2:sep]):
            return False
        return em[sep + 1:] == _SHA256_DER_PREFIX + hashlib.sha256(msg).digest()
    except Exception:
        return False


def verify_catalog_signature(data, sig_b64):
    try:
        raw = sig_b64.encode() if isinstance(sig_b64, str) else bytes(sig_b64)
        sig = base64.b64decode(raw.strip(), validate=True)
    except Exception:
        return False
    return _rsa_verify_sha256(sig, data)


def _embedded_placeholder(data):
    """(placeholder_bytes, sig) for an atomic catalog, else None.

    build-cdn embeds the signature as the last JSON key `_sig`, computed over
    the placeholder bytes with `"_sig":""`. Exact surgery only: the base64
    value contains no quotes/backslash, so `"_sig":"<value>"` must occur
    exactly once in the raw bytes (no re-serialization equivalence assumed).
    """
    try:
        sig = json.loads(data).get("_sig")
    except Exception:
        return None
    if not isinstance(sig, str) or not sig:
        return None
    needle = b'"_sig":"' + sig.encode() + b'"'
    if data.count(needle) != 1:
        return None
    return data.replace(needle, b'"_sig":""'), sig


def _catalog_ok(data, sig=None):
    """Atomic (embedded `_sig`) verification first; legacy pair as fallback.

    The pair path exists only for catalogs published before the atomic
    embedding (an edge PoP may still serve one): its skew window is bounded
    by the short CDN TTL for catalog/sig objects (scripts/upload-cdn.sh).
    """
    emb = _embedded_placeholder(data)
    if emb is not None:
        return verify_catalog_signature(emb[0], emb[1])
    return sig is not None and verify_catalog_signature(data, sig)


def _verified_cached_catalog(dest, sig_dest):
    """Parsed cached catalog iff the cached signature verifies it, else None."""
    try:
        data = dest.read_bytes()
    except Exception:
        return None
    sig = None
    if _embedded_placeholder(data) is None:
        try:
            sig = sig_dest.read_bytes()
        except Exception:
            return None
    if not _catalog_ok(data, sig):
        return None
    try:
        return json.loads(data)
    except Exception:
        return None


def load_catalog(force=False):
    dest = CDN_DIR / "catalog.json"
    sig_dest = CDN_DIR / "catalog.json.sig"
    stale = True
    try:
        stale = force or (time.time() - dest.stat().st_mtime) > CATALOG_TTL_S
    except Exception:
        stale = True
    if not stale:
        cached = _verified_cached_catalog(dest, sig_dest)
        if cached is not None:
            return cached
        stale = True  # legacy/unverified cache: fail closed, refetch signed
    if stale:
        try:
            # Atomic catalogs verify standalone (no .sig fetch). Legacy pair
            # mismatch = publish-in-progress or edge skew between the two
            # objects: retry the pair a few times before failing closed;
            # a verified stale cache (below) still wins over hard failure.
            data = sig = None
            for attempt in range(3):
                data = get_bytes(f"{cdn_base()}/catalog.json")
                emb = _embedded_placeholder(data)
                if emb is not None:
                    if not verify_catalog_signature(emb[0], emb[1]):
                        raise ValueError("catalog signature verification failed")
                    sig = None
                    break
                sig = get_bytes(f"{cdn_base()}/catalog.json.sig")
                if verify_catalog_signature(data, sig):
                    break
                if attempt < 2:
                    time.sleep((1, 3)[attempt])
            else:
                raise ValueError("catalog signature verification failed")
            CDN_DIR.mkdir(parents=True, exist_ok=True)
            if sig is not None:
                sig_tmp = sig_dest.with_name(f"catalog.json.sig.{os.getpid()}.tmp")
                sig_tmp.write_bytes(sig.strip() + b"\n")
                sig_tmp.replace(sig_dest)
            tmp = dest.with_name(f"catalog.json.{os.getpid()}.tmp")
            tmp.write_bytes(data)
            tmp.replace(dest)
        except Exception:
            cached = _verified_cached_catalog(dest, sig_dest)
            if cached is None:
                raise
            return cached
    return json.loads(dest.read_bytes())


def load_pack(lib):
    dest = CDN_DIR / "packs" / Path(lib["pack"]).name
    # Fail closed: the (signature-verified) catalog must carry pack_sha256
    # for every pack; a hashless entry is refused, never trusted. Together
    # with catalog signing this covers both pack-only and catalog+pack
    # tamper by anyone holding only the R2 publish credentials.
    expected = lib.get("pack_sha256") or None

    def verified(data):
        return bool(expected) and hashlib.sha256(data).hexdigest() == expected

    def decode(data):
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as f:
            raw = f.read(MAX_DECOMPRESSED_BYTES + 1)
        if len(raw) > MAX_DECOMPRESSED_BYTES:
            fail(f"CDN pack too large after decompression: {lib['pack']}")
        return json.loads(raw)  # bytes in: skips a full-size str copy

    # Parsed-pack cache: marshal of the already sha256-verified + decoded
    # pack, keyed by the catalog-signed pack_sha256 prefix + Python version.
    # Loads in ~3ms vs ~22ms gzip+JSON. ponytail: trusts local-fs writes to
    # ~/.editio/cdn/packs (same boundary as .pyc); a corrupt/foreign file
    # falls through to the verified gzip path below. Drop the cache if that
    # boundary ever stops being acceptable.
    def marshal_path():
        return dest.with_name(
            f"{dest.name}.{expected[:16]}.py{sys.version_info[0]}{sys.version_info[1]}.marshal"
        ) if expected else None

    def write_marshal(gz_len, parsed):
        path = marshal_path()
        if path is None or gz_len <= 256 * 1024:
            return
        try:
            blob = marshal.dumps(parsed)
            tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
            tmp.write_bytes(blob)
            tmp.replace(path)
        except Exception:
            pass

    path = marshal_path()
    if path is not None:
        try:
            hit = marshal.loads(path.read_bytes())
            if isinstance(hit, dict) and ("sections" in hit or "versions" in hit):
                return hit
        except Exception:
            pass  # missing/corrupt/stale-python cache: verified path below

    if dest.exists() and dest.stat().st_size <= MAX_DOWNLOAD_BYTES:
        cached = dest.read_bytes()
        if verified(cached):
            try:
                parsed = decode(cached)
            except Exception:
                # gzip/JSON itself is damaged: evict and refetch once below
                # instead of failing every call until the catalog TTL rolls.
                dest.unlink(missing_ok=True)
            else:
                write_marshal(len(cached), parsed)
                return parsed
    data = get_bytes(f"{cdn_base()}/{lib['pack']}")
    if not verified(data):
        fail(f"CDN pack integrity check failed (sha256 mismatch): {lib['pack']}")
    try:
        # Decode before caching: a corrupt fresh pack must not poison the cache.
        parsed = decode(data)
    except Exception:
        fail(f"CDN pack corrupt (gzip/json decode failed): {lib['pack']}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"{dest.name}.{os.getpid()}.tmp")
    tmp.write_bytes(data)
    tmp.replace(dest)
    write_marshal(len(data), parsed)
    return parsed


# --------------------------------------------------------------------- util

def parse_version(v):
    m = re.match(r"^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+](.*))?$", str(v).strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2) or 0), int(m.group(3) or 0), m.group(4) or "")


def cmp_version(a, b):
    pa, pb = parse_version(a), parse_version(b)
    if not pa and not pb:
        return (str(a) > str(b)) - (str(a) < str(b))
    if not pa:
        return -1
    if not pb:
        return 1
    if pa[:3] != pb[:3]:
        return -1 if pa[:3] < pb[:3] else 1
    if pa[3] == pb[3]:
        return 0
    if not pa[3]:
        return 1
    if not pb[3]:
        return -1
    return -1 if pa[3] < pb[3] else 1


def sorted_versions(lib):
    vs = [v["version"] for v in lib.get("versions", [])]
    return sorted(vs, key=_version_key, reverse=True)


def _version_key(v):
    # Tuple key equivalent to cmp_version (parseable > unparseable; release >
    # prerelease), parsed once per version instead of per comparison.
    p = parse_version(v)
    if p:
        return (1, p[0], p[1], p[2], 0 if p[3] else 1, p[3], "")
    return (0, 0, 0, 0, 0, "", str(v))


def pack_version_entries(pack):
    """All version entries in a pack; pre-multi-version packs become one."""
    entries = pack.get("versions") or []
    if entries:
        return entries
    return [{
        "version": pack.get("version"),
        "indexed_at": pack.get("indexed_at"),
        "source_commit": pack.get("source_commit"),
        "sections": pack.get("sections") or [],
    }]


def _norm_requested(v):
    """(token, parts): strip range operators and keep the first specifier
    ('^15.3.0' / '>=15.3.0, <16' -> '15.3.0', parts=3; '15' -> parts=1).
    Non-numeric tokens (snapshot ids) pass through with parts=0."""
    t = str(v or "").strip().lstrip("^~=<>").strip().lstrip("vV")
    t = re.split(r"[\s|,;]+", t)[0] if t else ""
    m = re.match(r"^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$", t)
    parts = 0 if not m else 1 + (m.group(2) is not None) + (m.group(3) is not None)
    return t, parts


def choose_version_entry(pack, requested):
    """(entry, match) — same rules as worker resolveVersion: exact -> minor
    (same major.minor, newest) -> major (same major, newest) -> latest.
    A partial request resolves at its own precision ('15' is a major spec,
    not 15.0.x); latest is the newest entry by version, never entries[0]."""
    entries = pack_version_entries(pack)
    req, parts = _norm_requested(requested)
    if req:
        for e in entries:
            if str(e.get("version") or "").lstrip("v") == req:
                return e, "exact"
        pw = parse_version(req)
        if pw:
            parsed = [(e, parse_version(str(e.get("version") or ""))) for e in entries]

            def newest(pred):
                hits = [e for e, p in parsed if p and pred(p)]
                if not hits:
                    return None
                return max(hits, key=lambda e: _version_key(str(e["version"])))

            if parts >= 2:
                hit = newest(lambda p: p[0] == pw[0] and p[1] == pw[1])
                if hit:
                    return hit, "minor"
            hit = newest(lambda p: p[0] == pw[0])
            if hit:
                return hit, "major"
    return max(entries, key=lambda e: _version_key(str(e.get("version") or ""))), "latest"


def resolve_candidates(catalog, needle):
    n = needle.strip().lower()
    if not n:
        return []
    out = []
    for lib in catalog["libraries"]:
        lid = lib["id"].lower()
        bare = lid.lstrip("/")
        name = lib["name"].lower()
        aliases = [a.lower() for a in lib.get("aliases", [])]
        # Tiered identity: id > name > id tail > alias > name prefix > id
        # segment > substring. Score = tier*10 + popularity bonus (0..4), so
        # a tier gap (>=10) can never be crossed by popularity, and a
        # same-tier rival is within 4 (see ambiguity check in cmd_docs).
        tier = 0
        if bare == n or lid == n:
            tier = 100
        elif name == n:
            tier = 95
        elif bare.endswith("/" + n):
            tier = 90
        elif n in aliases:
            tier = 85
        elif name.startswith(n):
            tier = 80
        elif bare.startswith(n + "/") or ("/" + n) in bare:
            tier = 70
        elif n in name or any(n in a for a in aliases):
            tier = 60
        if not tier:
            continue
        score = tier * 10 + min(4, (lib.get("popularity") or 0) // 25)
        out.append((score, lib))
    out.sort(key=lambda t: (-t[0], len(t[1]["name"])))
    return out


def find_library(catalog, needle):
    for lib in catalog["libraries"]:
        if lib["id"] == needle:
            return lib, None
    cands = resolve_candidates(catalog, needle)
    if cands and cands[0][0] >= 700:  # tier >= 70 (substring-only is too weak)
        return cands[0][1], needle
    return None, needle


def ambiguous_fuzzy(catalog, needle, served):
    """Libraries tied with `served` at the same identity tier for a fuzzy
    (non-id) needle; [] when served is the clear winner. Same tier means
    score within the 0..4 popularity bonus, i.e. top-second < 5."""
    cands = resolve_candidates(catalog, needle)
    if len(cands) < 2 or cands[0][1]["id"] != served["id"]:
        return []
    top = cands[0][0]
    tied = [lib for s, lib in cands if top - s < 5]
    return tied if len(tied) > 1 else []


# ------------------------------------------------------- query/score (port)

def query_terms(q):
    raw = []
    for piece in re.split(r"[^\w$#.]+", q):
        t = re.sub(r"^[._]+|[._]+$", "", piece)
        if not t:
            continue
        sub = re.split(r"(?<=[a-z0-9])(?=[A-Z])", t)
        ident = len(sub) > 1 or any(c in t for c in "_$#.")
        raw.append((t.lower(), 3 if ident else 1, ident))
        for s in sub:
            raw.append((s.lower(), 1, False))
    by = {}
    for t, w, ident in raw:
        if len(t) < 2 or len(t) > 40 or t in STOPWORDS:
            continue
        if t not in by or w > by[t][0]:
            by[t] = (w, ident)
    terms = [(t, w, ident) for t, (w, ident) in by.items()]
    terms.sort(key=lambda x: -x[1])
    return terms[:12]


_CT_PATTERNS = [
    re.compile(r"\{\/\*[\s\S]*?\*\/\}"),
    re.compile(r"\{#[\w.-]+\}"),
    re.compile(r"</?[A-Za-z][^>]*>"),
    re.compile(r"\[([^\]]+)\]\([^)]*\)"),
    re.compile(r"\s+"),
]


def clean_title(t):
    s = str(t or "")
    s = _CT_PATTERNS[0].sub("", s)
    s = _CT_PATTERNS[1].sub("", s)
    s = _CT_PATTERNS[2].sub("", s)
    s = _CT_PATTERNS[3].sub(r"\1", s)
    return _CT_PATTERNS[4].sub(" ", s).strip()


def norm_title(t):
    s = clean_title(t).lower()
    s = re.sub(r"[`*_]", "", s)
    s = re.sub(r"\s*\(.*$", "", s)
    return s.strip()


QUESTION_TITLE = re.compile(r"^(how|why|what|when|where|which|is|are|does|do|can|should|i'm|i am|my)\b", re.I)
QUESTION_QUERY = re.compile(r"^(how|why|what|when|where|which|can|should|do|does|is|are)\b", re.I)
JUNK_PAGE = re.compile(r"(^|/)(security|policies|policy|contribut\w*|licences?|code[-_]of[-_]conduct|authors|news)(/|\.|$)", re.I)
TRIVIAL_TITLE = re.compile(r"^(overview|introduction|index|contents?|summary|part \d+|untitled)$", re.I)
LOW_VALUE = re.compile(r"version history|changelog|release notes|breaking change|upgrade guide", re.I)


_SIG_PATTERNS = {}


def signature_at(content, ident):
    """Offset of the signature line for `ident`, or -1 (see worker hasSignature)."""
    pat = _SIG_PATTERNS.get(ident)
    if pat is None:
        pat = _SIG_PATTERNS[ident] = re.compile(
            r"(?:^|\n)\s*(?:\.\.\s*\w+::\s*|(?:async\s+)?(?:def|function|class|const|let|var|type|interface|fn|func|pub\s+fn)\s+|"
            r"export\s+(?:default\s+)?(?:function|class|const)\s+)?\$?" + re.escape(ident) + r"\s*[(<]",
            re.I,
        )
    m = pat.search(content)
    return m.start() if m else -1


def has_signature(content, ident):
    return signature_at(content, ident) >= 0


# ------------------------------------------------- content normalization port

SIG_DIRECTIVE = {"async function", "function", "method", "class", "classmethod", "staticmethod",
                 "attribute", "data", "exception", "decorator", "property", "type", "coroutine"}


def take_indented(lines, start, base_indent):
    i = start
    while i < len(lines) and lines[i].strip() == "":
        i += 1
    if i >= len(lines):
        return None
    indent = len(lines[i]) - len(lines[i].lstrip())
    if indent <= base_indent:
        return None
    body, end = [], i - 1
    while i < len(lines):
        line = lines[i]
        if line.strip() == "":
            body.append("")
            i += 1
            continue
        ind = len(line) - len(line.lstrip())
        if ind < indent:
            break
        body.append(line[indent:])
        end = i
        i += 1
    while body and body[-1] == "":
        body.pop()
    return body, end


def render_blocks(lines):
    out, i = [], 0
    while i < len(lines):
        line = lines[i]
        fence = re.match(r"\s*(```|~~~)", line)
        if fence:
            out.append(line)
            closed = False
            j = i + 1
            while j < len(lines):
                out.append(lines[j])
                if re.match(r"\s*" + re.escape(fence.group(1)), lines[j]):
                    closed = True
                    break
                j += 1
            if not closed:
                out.append(fence.group(1))
            i = j + 1
            continue
        cb = re.match(r"^(\s*)\.\.\s+(?:code-block|sourcecode|literalinclude)::\s*([\w+#.-]*)\s*$", line)
        if cb:
            blk = take_indented(lines, i + 1, len(cb.group(1)))
            if blk:
                out.append("```" + (cb.group(2) or ""))
                out.extend(blk[0])
                out.append("```")
                i = blk[1] + 1
            else:
                out.append(line)
                i += 1
            continue
        dm = re.match(r"^(\s*)\.\.\s+([\w -]+)::\s*(.*)$", line)
        if dm:
            kind, arg = dm.group(2).strip().lower(), dm.group(3).strip()
            if kind in SIG_DIRECTIVE:
                out.append("```")
                out.append(arg)
                out.append("```")
            elif re.match(r"^version(added|changed|removed)$", kind) or kind == "deprecated":
                label = kind.replace("version", "")
                label = label[:1].upper() + label[1:]
                if arg:
                    out.append(f"*{label}: {arg}*")
            elif arg:
                out.append(arg)
            blk = take_indented(lines, i + 1, len(dm.group(1)))
            if blk:
                out.extend(render_blocks(blk[0]))
                i = blk[1] + 1
            else:
                i += 1
            continue
        lit = re.match(r"^(\s*)(.*\S)::\s*$", line)
        if lit and not re.match(r"^(\.\.|https?:)", lit.group(2).strip()):
            intro = lit.group(2).rstrip()
            out.append(intro if intro.endswith(":") else intro + ":")
            blk = take_indented(lines, i + 1, len(lit.group(1)))
            if blk:
                out.extend(["", "```", *blk[0], "```"])
                i = blk[1] + 1
            else:
                i += 1
            continue
        if re.match(r"^\s*[-=*_]{4,}\s*$", line):
            i += 1
            continue
        if re.match(r"^\s*</?[A-Z][A-Za-z0-9]*(\s[^>]*)?>\s*$", line):
            i += 1
            continue
        out.append(line)
        i += 1
    return out


def normalize_content(text):
    lines = str(text or "").replace("\r\n", "\n").split("\n")
    s = "\n".join(render_blocks(lines))
    s = re.sub(r":([a-z][\w.+-]*):`([^`]*)`", r"`\2`", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


_FENCE_RE = re.compile(r"\s*(```|~~~)")


def truncate_safe(text, max_chars):
    if len(text) <= max_chars:
        return text, False
    if max_chars <= 0:
        return "", True
    cut = text[:max_chars]
    nl = cut.rfind("\n")
    if nl > max_chars * 0.5:
        cut = cut[:nl]
    open_fence = False
    for line in cut.split("\n"):
        if _FENCE_RE.match(line):
            open_fence = not open_fence
    if open_fence:
        cut += "\n```"
    return cut + "\n\n…", True


def _fit_content(full, terms, cap):
    # Head-truncate usually, but pick the window (head or one anchored 300
    # chars before a term's first hit) covering the most query weight:
    # a generic word at offset 0 must not hide a late API signature.
    # `terms` items are plain strings or (term, weight[, ident]) tuples.
    # Runs on the <=10 served sections only; scoring reuses str.find/count.
    if len(full) > cap > 0:
        # Terms: plain strings, (term, weight), or (term, weight, ident).
        pairs = []
        for t in terms:
            if isinstance(t, (tuple, list)):
                pairs.append((t[0], t[1], bool(t[2]) if len(t) > 2 else t[1] >= 3))
            else:
                pairs.append((t, 1, False))
        pairs = [(t, w, i) for t, w, i in pairs if t]
        low = full.lower()
        # Lexicographic window score: identifier weight present first (never
        # trade a head-kept signature name for generic words), then total
        # distinct weight, then rarity (a name occurring once beats intro
        # filler repeated throughout). Same-set ties keep the head.
        rare = {t: 1 / (1 + low.count(t)) for t, _w, _i in pairs}
        starts = {0}
        for t, _w, _i in pairs:
            pos = low.find(t)
            if pos > 0:
                starts.add(max(0, pos - 300))
        best_start, best_score = 0, None
        for start in sorted(starts):
            window = low[start:start + cap]
            score = (
                sum(w for t, w, i in pairs if i and t in window),
                sum(w for t, w, _i in pairs if t in window),
                sum(rare[t] for t, _w, _i in pairs if t in window),
            )
            if best_score is None or score > best_score:
                best_start, best_score = start, score
        if best_start:
            start = best_start
            nl = full.find("\n", start)
            hit = min((low.find(t) for t, _w, _i in pairs if low.find(t) >= start), default=start)
            if 0 <= nl < hit:
                start = nl + 1
            room = max(0, cap - 1 - 4)
            content = "…" + full[start:start + room]
            fences = sum(1 for ln in content.split("\n") if _FENCE_RE.match(ln))
            if fences % 2:
                content += "\n```"
            return content, True
    return truncate_safe(full, cap)


# ------------------------------------------------------------------- search

def run_search(sections, query, lang, limit):
    qterms = query_terms(query)
    if not qterms:
        return [], "none"
    prepared = []
    df = {t: 0 for t, _w, _i in qterms}
    for s in sections:
        title = clean_title(s.get("title")).lower()
        heading = str(s.get("heading_path") or "").lower()
        head = f"{title} {heading}"
        body = str(s.get("content") or "").lower()
        page = str(s.get("page") or "").lower()
        # Per-term field counts computed ONCE here and reused by the scoring
        # loop (previously: df substring checks + 5 recounts per term per
        # section = 8 full scans of the body for every query term).
        counts = []
        for t, _w, _i in qterms:
            c = (head.count(t), body.count(t), page.count(t), title.count(t), heading.count(t))
            counts.append(c)
            if c[0] or c[1] or c[2]:
                df[t] += 1
        dl = (body.count(" ") + 1) + 3 * (head.count(" ") + 1) + 2 * (page.count(" ") + 1)
        # _nt from the already-cleaned title (norm_title(title) recleans it).
        nt = re.sub(r"\(.*$", "", re.sub(r"[`*_]", "", title)).strip()
        prepared.append({**s, "_head": head, "_title": title, "_heading": heading,
                         "_body": body, "_page": page, "_dl": dl,
                         "_nt": nt, "_counts": counts})
    n = len(prepared)
    avgdl = (sum(p["_dl"] for p in prepared) / n) if n else 1
    idf = {t: math.log(1 + (n - c + 0.5) / (c + 0.5)) for t, c in df.items()}
    anchors = ([t for t, w, ident in qterms if ident] or [t for t, w, ident in qterms])[:2]
    anchor_pats = [re.compile(r"(?<![a-z0-9$])" + re.escape(a) + r"(?![a-z0-9$])") for a in anchors]
    ident_terms = [t for t, w, ident in qterms if ident]
    total_w = sum(w for _t, w, _i in qterms)
    phrase = " ".join(t for t, _w, _i in qterms)
    query_is_question = QUESTION_QUERY.search(query.strip()) is not None
    ident_seen = False
    # Title-equality terms for promotion tier below: a query term that is not
    # a mere substring of a longer term ("set" inside "queryset" never counts).
    _all_terms = [t for t, _w, _i in qterms]
    eq_terms = {t for t in _all_terms if not any(t != u and t in u for u in _all_terms)}

    rows = []
    for r in prepared:
        cov = 0.0
        base = 0.0
        for ci, (t, w, _ident) in enumerate(qterms):
            head_tf, body_tf, page_tf, title_tf, heading_tf = r["_counts"][ci]
            if head_tf:
                cov += w * 2
            elif body_tf:
                cov += w
            # Field weights approximating FTS bm25(title 12, heading 5, body 1,
            # page 2), damped because one shared saturation curve would pin
            # every title hit at the cap.
            tf = body_tf + 6 * title_tf + 3 * heading_tf + 2 * page_tf
            if tf:
                k1, b = 1.2, 0.75
                base += idf[t] * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * r["_dl"] / avgdl))
        if not base:
            # Every boost below multiplies score (=0), and ident_seen needs an
            # ident in body, which implies base>0. Skipping is ranking-neutral
            # and avoids the regex battery (signature_at etc.) on misses.
            continue
        coverage = cov / (total_w * 2) if total_w else 0
        score = base * (0.25 + 1.75 * coverage)
        if len(qterms) > 1 and phrase in r["_body"]:
            score += base * 0.5
        if any(t in r["_page"] for t, _w, _i in qterms):
            score *= 1.35
        nt = r["_nt"]
        title_hit = False
        for ident in ident_terms:
            if nt == ident:
                score *= 4.0
                title_hit = True
            elif nt.startswith(ident):
                score *= 2.6
                title_hit = True
            elif ident in nt:
                score *= 1.7
                title_hit = True
        if not title_hit:
            for ident in ident_terms:
                if ident in r["_head"]:
                    score *= 1.35
                    title_hit = True
                    break
        if not title_hit:
            plain = 1.6 if len(qterms) <= 2 else 1.3 if len(qterms) == 3 else 1.1
            for t, _w, _i in qterms:
                if nt == t or nt.startswith(t):
                    score *= plain
                    title_hit = True
                    break
        signature = False
        raw_content = str(r.get("content") or "")
        for ident in ident_terms:
            if ident in r["_body"]:
                ident_seen = True
        for a in anchors:
            if a not in r["_body"]:
                continue
            at = signature_at(raw_content, a)
            if at >= 0:
                signature = True
                score *= 1.45
                # A definition at the very open of the section is its primary
                # topic ("Creating tasks" opens with `.. function:: create_task`);
                # the same signature buried later is a mention in passing
                # ("Task groups" defines TaskGroup first, create_task after).
                if at < 240:
                    score *= 1.2
                break
        if not query_is_question and QUESTION_TITLE.search(nt):
            score *= 0.55
        if re.search(r"\bvs\.?\b|versus|different from|compared? to", nt):
            score *= 0.75
        depth = len(str(r.get("heading_path") or "").split("›"))
        if depth >= 6:
            score *= 0.82
        elif depth >= 5:
            score *= 0.9
        if TRIVIAL_TITLE.match(nt) and not ident_terms:
            score *= 0.8
        if JUNK_PAGE.search(r["_page"]):
            score *= 0.3
        if re.search(r"upgrading|migration|whatsnew|release-notes|changelog|go1\.\d+", r["_page"]):
            score *= 0.4
        if LOW_VALUE.search(r["_title"]):
            score *= 0.3
        if r.get("kind") == "code":
            score *= 1.05
        low_page = JUNK_PAGE.search(r["_page"]) or re.search(
            r"upgrading|migrat\w*|whatsnew|release-notes|changelog|go1\.\d+", r["_page"])
        leaf = re.sub(r"[^a-z0-9$]", "", (r["_page"].split("/") or [""])[-1])
        page_is_api = (not low_page) and any(leaf == re.sub(r"[^a-z0-9$]", "", a) for a in anchors)
        if page_is_api:
            score *= 2.2
        # Exact = THIS section is the named API (its own title names the anchor),
        # not merely a section on that API's page: page-wide exactness promoted
        # every section of e.g. Next.js .../proxy to one tied score and left
        # top-1 to pack order ("Producing a response"). The page-level boost
        # above still applies to all sections on the page.
        # Title-led match counts for any anchor; mere containment only for
        # identifier anchors ("Reading ... in a nested `generateStaticParams`"),
        # so generic words cannot make "File-based Metadata" exact for "file".
        exact_title = (not low_page) and any(
            nt == a or nt.startswith(a) or (a in ident_terms and p.search(nt))
            for a, p in zip(anchors, anchor_pats))
        # THIS section's title is exactly a query term ("filter()" for
        # "QuerySet filter", primary term only in its heading breadcrumb).
        # Coverage >= 0.9 keeps generic title collisions ("Middleware" for
        # "proxy middleware", cov 0.75) out of the top promotion tier.
        title_eq = (not low_page) and coverage >= 0.9 and nt in eq_terms
        rows.append({**r, "coverage": coverage, "score": score, "pre": score,
                     "pageApi": page_is_api,
                     "exactTitle": exact_title, "titleEq": title_eq,
                     "signature": signature})

    rows = [r for r in rows if r["score"] > 0]
    rows.sort(key=lambda r: (-r["score"], -r["coverage"]))
    best = rows[0]["score"] if rows else 0
    promoted = False
    for r in rows:
        # Tier 2 (titleEq, +2) outranks tier 1 (anchor-led exactTitle, +1);
        # within a tier the sort below orders by pre. Tier 1 is gated: an
        # incidental exact section with tiny pre and low coverage ("File-
        # based Metadata" for "... file ...", pre 11% of best, cov 0.40)
        # must not flatten-jump over real sections at best*1.2.
        # No signature sub-tier: the signature boost is already in `pre`.
        if r.get("titleEq"):
            target = best * 1.2 + 2
        elif r["exactTitle"] and (r["pre"] >= 0.2 * best or r["coverage"] >= 0.8):
            target = best * 1.2 + 1
        else:
            continue
        if r["score"] < target:
            r["score"] = target
            promoted = True
    if promoted:
        # Promotion sets exact sections to one target score; break the tie by
        # page-level exactness, then pre-promotion score, not pack order.
        rows.sort(key=lambda r: (-r["score"], -r["pageApi"], -r["pre"], -r["coverage"]))
    if lang:
        want = lang.lower()
        rows.sort(key=lambda r: ((str(r.get("lang") or "").lower() == want), r["score"], r["pre"]), reverse=True)
    top = rows[:limit]
    if not top:
        quality = "none"
    elif ident_terms:
        quality = "strong" if ident_seen or top[0]["exactTitle"] else "weak"
    else:
        # An exact-title top hit is strong even when a second context word
        # ("proxy middleware" → "Proxy function") never appears in it.
        quality = "strong" if top[0]["coverage"] >= 0.6 or top[0]["exactTitle"] else "weak"
    return top, quality


def print_json(obj):
    # Compact separators: indentation is pure token waste for an agent reader.
    print(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))


def _fetch_json(url, timeout=5):
    import urllib.request

    req = urllib.request.Request(url, headers={"accept": "application/json", "user-agent": "editio-fetch/1.0"})
    ctx = ssl_context() if url.startswith("https") else None
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as res:
        return json.loads(res.read(2_000_000).decode("utf-8", "replace"))


def registry_suggestions(name):
    """Best-effort pointers for a library missing from the catalog.

    editio only indexes its curated catalog; a miss should still give the
    agent a real homepage/repository to fall back to instead of a dead end.
    Registries: npm search, crates.io search, PyPI direct lookup. Disabled
    offline with EDITIO_REGISTRY_SUGGESTIONS=0. ponytail: suggestions only —
    on-demand indexing would need write credentials on every client.
    """
    if os.environ.get("EDITIO_REGISTRY_SUGGESTIONS", "1").strip().lower() in ("0", "false", "no"):
        return []
    q = str(name or "").strip()
    if not q or len(q) > 80:
        return []
    slug = re.sub(r"[^A-Za-z0-9_.-]+", "-", q).strip("-").lower()

    # Three registries in parallel: sequential worst case was 3 x 5s of pure
    # waiting on the unknown-library path. Each fetcher swallows its errors.
    def _npm():
        import urllib.parse

        try:
            data = _fetch_json(f"https://registry.npmjs.org/-/v1/search?text={urllib.parse.quote(q)}&size=3")
        except Exception:
            return []
        out = []
        for obj in (data or {}).get("objects") or []:
            pkg = obj.get("package") or {}
            links = pkg.get("links") or {}
            out.append({
                "registry": "npm", "name": pkg.get("name"),
                "version": pkg.get("version"),
                "homepage": links.get("homepage") or pkg.get("links", {}).get("npm"),
                "repository": links.get("repository"),
                "url": links.get("npm"),
            })
        return out

    def _crates():
        import urllib.parse

        try:
            data = _fetch_json(f"https://crates.io/api/v1/crates?q={urllib.parse.quote(q)}&per_page=3")
        except Exception:
            return []
        return [{
            "registry": "crates.io", "name": c.get("name"),
            "version": c.get("max_stable_version"),
            "homepage": c.get("homepage"),
            "repository": c.get("repository"),
            "url": f"https://crates.io/crates/{c.get('name')}",
        } for c in (data or {}).get("crates") or []]

    def _pypi():
        if not slug:
            return []
        try:
            data = _fetch_json(f"https://pypi.org/pypi/{slug}/json")
        except Exception:
            return []
        info = (data or {}).get("info") or {}
        if not info.get("name"):
            return []
        return [{
            "registry": "pypi", "name": info.get("name"),
            "version": info.get("version"),
            "homepage": info.get("home_page") or info.get("project_url"),
            "repository": (info.get("project_urls") or {}).get("Repository") or (info.get("project_urls") or {}).get("Homepage"),
            "url": info.get("project_url") or f"https://pypi.org/project/{info.get('name')}/",
        }]

    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=3) as ex:
        parts = list(ex.map(lambda f: f(), (_npm, _crates, _pypi)))
    return [s for part in parts for s in part if s.get("name")][:6]


# ------------------------------------------------------------------ commands

def cmd_resolve(name):
    try:
        catalog = load_catalog()
    except Exception:
        fail(CDN_DOWN)
    if not resolve_candidates(catalog, name):
        # Cached catalog may predate a newly added library: refresh once.
        try:
            catalog = load_catalog(force=True)
        except Exception:
            pass
    libs = []
    for score, lib in resolve_candidates(catalog, name)[:5]:
        libs.append({
            "id": lib["id"], "name": lib["name"],
            **({"homepage": lib["homepage"]} if lib.get("homepage") else {}),
            **({"latest_version": lib["latest_version"]} if lib.get("latest_version") else {}),
            **({"upstream_latest": lib["upstream_version"]} if lib.get("upstream_version") else {}),
        })
    if libs:
        print_json({"ok": True, "query": name, "indexed": True, "libraries": libs})
    else:
        print_json({
            "ok": True, "query": name, "indexed": False, "libraries": [],
            "suggestions": registry_suggestions(name),
            "hint": "not in the editio catalog; fall back to the official docs (homepage/repository above), do not guess an id",
        })


def cmd_versions(library_id):
    try:
        catalog = load_catalog()
    except Exception:
        fail(CDN_DOWN)
    lib, _ = find_library(catalog, library_id)
    if not lib:
        try:
            catalog = load_catalog(force=True)
            lib, _ = find_library(catalog, library_id)
        except Exception:
            pass
    if not lib:
        fail(f"unknown libraryId: {library_id}")
    vers = sorted_versions(lib)
    vmap = {v["version"]: v for v in lib.get("versions", [])}
    print_json({
        "ok": True,
        "library": {"id": lib["id"], "name": lib["name"], "license": lib.get("license")},
        "latest": vers[0] if vers else None,
        "versions": [{"version": v, "indexed_at": (vmap.get(v) or {}).get("indexed_at")} for v in vers],
    })


# ------------------------------------------------- manifest version detect
# ponytail: exact hits (lockfile/node_modules) beat manifest ranges across
# the whole walk; nearest dir wins within each class. Ancestors walked to
# the .git root (no .git: stop at $HOME when cwd is under it, else root).
# YAML lockfiles (yarn Berry/pnpm) not parsed — no stdlib YAML; upgrade path
# is a tolerant line parser if those prove common in the wild.

# Specifiers that point at a place, not a version: digits in them are noise
# ("file:../pkg-2" is not version 2).
_NON_VERSION_SPEC = re.compile(
    r"\s*(?:file|link|portal|workspace|catalog|git(?:\+\w+)?|https?|github|gitlab|bitbucket):", re.I)


def _clean_req_version(raw):
    if isinstance(raw, dict):
        raw = raw.get("version") or ""
    if _NON_VERSION_SPEC.match(str(raw or "")):
        return None
    m = re.search(r"(\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?)", str(raw or ""))
    return m.group(1) if m else None


def _norm_name(s):
    return re.sub(r"\s+", "-", str(s or "").strip().lower().replace("_", "-")).lstrip("@")


# Marker in a _dep_names set: the registry package is known, match it exactly.
_CANONICAL = "="


def _dep_names(lib):
    lid = _norm_name(str(lib.get("id") or "").lstrip("/"))
    names = {lid, lid.rsplit("/", 1)[-1]}
    if lib.get("name"):
        names.add(_norm_name(lib["name"]))
    for a in lib.get("aliases") or []:
        names.add(_norm_name(a))
    # Canonical registry package name (catalog `package`/`versionSource`),
    # e.g. npm "@tanstack/react-query" — the only reliable scoped match.
    vs = lib.get("versionSource") if isinstance(lib.get("versionSource"), dict) else {}
    pkg = lib.get("package") or vs.get("package")
    ptype = lib.get("package_type") or vs.get("type")
    if pkg and ptype not in ("static", "github-tags"):
        canon = _norm_name(pkg)
        names.add(canon)
        # Canonical package known: bare names must not let other scopes
        # (@evil/react-query) or the bare last segment claim a match via
        # _name_hit's scoped fallback. Keep only the canonical name and
        # slash-bearing names (catalog id path); unscoped deps then match
        # only when they are the canonical package itself.
        names = {canon, _CANONICAL} | {n for n in names if "/" in n}
    return {n for n in names if n}


def _name_hit(dep, names, lid):
    scoped = str(dep or "").strip().startswith("@")
    d = _norm_name(dep)
    if not d:
        return False
    if d in names:
        return True
    # Scoped fallback for pre-`package` catalogs: @scope/react-query vs the
    # "react query" alias. Canonical `package` names match exactly above.
    # @types/react is versioned apart from react, so it never counts.
    if scoped and _CANONICAL not in names and not d.startswith("types/") and d.rsplit("/", 1)[-1] in names:
        return True
    # path-style deps (Go modules): github.com/gin-gonic/gin ends with the id
    return bool(lid) and (d == lid or d.endswith("/" + lid))


# Manifest/lockfile reads in a cloned repo are attacker-controlled input:
# cap file size before reading so a planted multi-GB lockfile cannot OOM
# every versionless docs query (matches the capped-download posture above).
MAX_MANIFEST_BYTES = 32 * 1024 * 1024


def _read_capped_text(p):
    try:
        if p.stat().st_size > MAX_MANIFEST_BYTES:
            return None
    except Exception:
        return None
    try:
        return p.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return None


def _toml_keys(raw):
    return [k.strip("\"'") for k in re.findall(r'"[^"]*"|\'[^\']*\'|[^.\s]+', raw)]


def _toml_uncomment(line):
    if "#" not in line:
        return line
    quote = None
    for i, ch in enumerate(line):
        if quote:
            if ch == quote:
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == "#":
            return line[:i]
    return line


def _toml_value(v):
    v = v.strip()
    if v[:1] == "[":
        return [a or b for a, b in re.findall(r'"([^"]*)"|\'([^\']*)\'', v)]
    if v[:1] == "{":
        return {k: x.strip().strip("\"'") for k, x in
                re.findall(r'([\w-]+)\s*=\s*("[^"]*"|\'[^\']*\'|\[[^\]]*\]|[^,}]+)', v)}
    return v.strip("\"'")


def _toml_loads(text):
    """tomllib.loads, or a subset parser where tomllib is missing (< 3.11).

    # ponytail: the subset covers what dependency files use (tables, arrays of
    # tables, strings, inline tables, multi-line arrays); no escapes, numbers
    # and dates stay strings. Drop it once Python 3.11 is the floor.
    """
    try:
        import tomllib
    except ImportError:
        tomllib = None
    if tomllib:
        return tomllib.loads(text)

    def walk(node, keys):
        for k in keys:
            node = node.setdefault(k, {})
            if isinstance(node, list):
                node = node[-1] if node else {}
            if not isinstance(node, dict):
                return {}
        return node

    root = {}
    cur = root
    lines = iter(text.splitlines())
    for line in lines:
        line = _toml_uncomment(line).strip()
        if line.startswith("[[") and line.endswith("]]"):
            keys = _toml_keys(line[2:-2])
            cur = {}
            bucket = walk(root, keys[:-1]).setdefault(keys[-1], []) if keys else None
            if isinstance(bucket, list):
                bucket.append(cur)
            continue
        if line.startswith("[") and line.endswith("]"):
            cur = walk(root, _toml_keys(line[1:-1]))
            continue
        m = re.match(r"""("[^"]*"|'[^']*'|[\w.-]+(?:\s*\.\s*[\w-]+)*)\s*=\s*(.*)$""", line)
        if not m:
            continue
        value = m.group(2)
        fence = value[:3]
        if fence in ('"""', "'''"):
            if fence not in value[3:]:
                for extra in lines:
                    if fence in extra:
                        break
            continue
        if value[:1] == "[":
            def depth(v):
                bare = re.sub(r'"[^"]*"|\'[^\']*\'', "", v)
                return bare.count("[") - bare.count("]")
            parts, open_ = [value], depth(value)
            while open_ > 0:
                extra = next(lines, None)
                if extra is None:
                    break
                extra = _toml_uncomment(extra)
                parts.append(extra)
                open_ += depth(extra)
            value = " ".join(parts)
        keys = _toml_keys(m.group(1))
        walk(cur, keys[:-1])[keys[-1]] = _toml_value(value)
    return root


def _pick_for_cwd(hits, dirpath):
    """Version for the workspace the cwd is in, from {workspace dir: version}.

    Nearest enclosing workspace wins, then the root ("."); from outside every
    declaring workspace only a unanimous version counts.
    """
    try:
        rel = Path.cwd().resolve().relative_to(Path(dirpath).resolve()).as_posix()
    except Exception:
        rel = "."
    near = [w for w in hits if w == "." or rel == w or rel.startswith(w + "/")]
    if near:
        return hits[max(near, key=lambda w: 0 if w == "." else len(w))]
    vals = set(hits.values())
    return vals.pop() if len(vals) == 1 else None


_NPM_SECTIONS = ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies")


def _pnpm_lock_version(text, dirpath, names, lid):
    # ponytail: indentation scan of pnpm's own machine-written YAML (v5-v9),
    # not a YAML parser.
    hits = {}
    importers = False
    workspace, section, dep = ".", False, None
    for line in text.splitlines():
        body = line.strip()
        if not body or body.startswith("#"):
            continue
        ind = len(line) - len(line.lstrip(" "))
        key, _, val = body.partition(": ") if ": " in body else (body.rstrip(":"), "", "")
        key = key.strip("\"'")
        if ind == 0:
            importers = key == "importers"
            workspace, section, dep = ".", key in _NPM_SECTIONS, None
            continue
        if importers:
            if ind == 2:
                workspace, section, dep = key, False, None
                continue
            if ind == 4:
                section, dep = key in _NPM_SECTIONS, None
                continue
            ind -= 4
        if not section:
            continue
        raw = None
        if ind == 2:
            dep, raw = key, val  # v5 inline form: "next: 15.3.4_react@18"
        elif ind == 4 and key == "version":
            raw = val
        if raw and dep and _name_hit(dep, names, lid):
            v = _clean_req_version(raw.strip("\"'"))
            if v:
                hits.setdefault(workspace, v)
    return _pick_for_cwd(hits, dirpath)


def _declared_npm_spec(dirpath, names, lid):
    """Raw specifier from the nearest package.json, cwd up to dirpath."""
    try:
        cwd = Path.cwd()
    except Exception:
        return None
    for d in [cwd, *cwd.parents]:
        try:
            data = json.loads(_read_capped_text(d / "package.json"))
            for sec in _NPM_SECTIONS:
                for dep, raw in (data.get(sec) or {}).items():
                    if _name_hit(dep, names, lid):
                        return str(raw)
        except Exception:
            pass
        if d == Path(dirpath):
            break
    return None


def _yarn_lock_version(text, dirpath, names, lid):
    found = []  # (ranges, version); classic and berry headers
    ranges = None
    for line in text.splitlines():
        if line[:1] not in (" ", "#", "") and line.rstrip().endswith(":"):
            ranges = []
            for desc in line.rstrip()[:-1].replace('"', "").split(","):
                desc = desc.strip()
                at = desc.rfind("@", 1)
                at = desc.find("@", 1) if "@npm:" in desc else at
                if at > 0 and _name_hit(desc[:at], names, lid):
                    ranges.append(re.sub(r"^npm:", "", desc[at + 1:]))
            continue
        m = re.match(r'\s+version:?\s+"?([^"\s]+)', line)
        if m and ranges:
            v = _clean_req_version(m.group(1))
            if v:
                found.append((ranges, v))
            ranges = None
    if len({v for _, v in found}) > 1:
        spec = _declared_npm_spec(dirpath, names, lid)
        found = [f for f in found if spec and re.sub(r"^npm:", "", spec) in f[0]]
    return found[0][1] if found else None


def _bun_lock_version(text, names, lid):
    # ponytail: hoisted entries only ("next", not "web/next"); bun.lock is
    # JSONC (trailing commas), so scan "packages" instead of json.loads.
    for m in re.finditer(r'"([^"]+)":\s*\[\s*"(@?[^"@]+)@([^"]+)"', text):
        if m.group(1) == m.group(2) and _name_hit(m.group(1), names, lid):
            v = _clean_req_version(m.group(3))
            if v:
                return v
    return None


def _lockfile_versions(dirpath, names, lid):
    """Exact locked (version, source) or None. Stdlib/line parsers only."""
    import json as _json

    p = Path(dirpath) / "package-lock.json"
    if p.exists():
        try:
            data = _json.loads(_read_capped_text(p))
        except Exception:
            data = None
        if isinstance(data, dict):
            pkgs = data.get("packages")
            if isinstance(pkgs, dict) and pkgs:
                # {workspace: (node_modules depth, version)}: shallowest wins
                best = {}
                for key, meta in pkgs.items():
                    if not key or not isinstance(meta, dict) or "node_modules/" not in key:
                        continue
                    dep = key.rsplit("node_modules/", 1)[-1]
                    if not _name_hit(dep, names, lid):
                        continue
                    v = _clean_req_version(meta.get("version"))
                    if v:
                        depth = key.count("node_modules/")
                        ws = key.split("node_modules/", 1)[0].strip("/") or "."
                        if ws not in best or depth < best[ws][0]:
                            best[ws] = (depth, v)
                v = _pick_for_cwd({w: b[1] for w, b in best.items()}, dirpath)
                if v:
                    return v, "package-lock.json"
            deps = data.get("dependencies")  # lockfile v1: nested tree
            if isinstance(deps, dict):
                stack = [deps]
                while stack:
                    for dep, meta in stack.pop().items():
                        if not isinstance(meta, dict):
                            continue
                        if _name_hit(dep, names, lid):
                            v = _clean_req_version(meta.get("version"))
                            if v:
                                return v, "package-lock.json"
                        sub = meta.get("dependencies")
                        if isinstance(sub, dict):
                            stack.append(sub)
    for fname, parse in (
        ("pnpm-lock.yaml", lambda t: _pnpm_lock_version(t, dirpath, names, lid)),
        ("yarn.lock", lambda t: _yarn_lock_version(t, dirpath, names, lid)),
        ("bun.lock", lambda t: _bun_lock_version(t, names, lid)),
    ):
        p = Path(dirpath) / fname
        if p.exists():
            v = parse(_read_capped_text(p) or "")
            if v:
                return v, fname
    p = Path(dirpath) / "composer.lock"
    if p.exists():
        try:
            data = _json.loads(_read_capped_text(p))
        except Exception:
            data = None
        if isinstance(data, dict):
            for sec in ("packages", "packages-dev"):
                for meta in data.get(sec) or []:
                    if isinstance(meta, dict) and _name_hit(meta.get("name", ""), names, lid):
                        v = _clean_req_version(meta.get("version"))
                        if v:
                            return v, "composer.lock"
    p = Path(dirpath) / "Pipfile.lock"
    if p.exists():
        try:
            data = _json.loads(_read_capped_text(p))
        except Exception:
            data = None
        if isinstance(data, dict):
            for sec in ("default", "develop"):
                for dep, meta in (data.get(sec) or {}).items():
                    if _name_hit(dep, names, lid):
                        v = _clean_req_version((meta or {}).get("version") if isinstance(meta, dict) else meta)
                        if v:
                            return v, "Pipfile.lock"
    # Cargo.lock / poetry.lock / uv.lock share the [[package]] name+version shape.
    # ponytail: duplicate versions of one dep in a lock — first entry wins.
    for fname in ("Cargo.lock", "poetry.lock", "uv.lock"):
        p = Path(dirpath) / fname
        if not p.exists():
            continue
        try:
            data = _toml_loads(_read_capped_text(p))
        except Exception:
            continue
        for meta in data.get("package") or []:
            if isinstance(meta, dict) and _name_hit(meta.get("name", ""), names, lid):
                v = _clean_req_version(meta.get("version"))
                if v:
                    return v, fname
    return None


def _installed_version(dirpath, names, lid):
    """Exact installed npm version from node_modules/<dep>/package.json, or None.

    Only deps declared in this dir's package.json are considered, so a stray
    transitive package never wins. Covers projects with no committed lockfile.
    # ponytail: npm/yarn-classic/pnpm node_modules only; Python site-packages
    # and vendored Go/Cargo trees not read — upgrade path: importlib.metadata
    # when the active interpreter is the project venv.
    """
    import json as _json

    p = Path(dirpath) / "package.json"
    if not p.exists():
        return None
    try:
        data = _json.loads(_read_capped_text(p))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    for sec in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
        for dep in (data.get(sec) or {}):
            if not _name_hit(dep, names, lid) or ".." in dep or dep.startswith("/"):
                continue
            meta = Path(dirpath) / "node_modules" / dep / "package.json"
            try:
                v = _clean_req_version(_json.loads(_read_capped_text(meta)).get("version"))
            except Exception:
                continue
            if v:
                return v, f"node_modules/{dep}"
    return None


def _pnpm_workspace(dirpath):
    """(catalogs {name: {dep: spec}}, package globs) of the enclosing workspace."""
    catalogs, globs = {}, []
    for d in [Path(dirpath), *Path(dirpath).parents]:
        p = d / "pnpm-workspace.yaml"
        if p.exists():
            top = name = None
            for line in (_read_capped_text(p) or "").splitlines():
                body = re.sub(r"\s+#.*$", "", line).strip()
                if not body or body.startswith("#"):
                    continue
                ind = len(line) - len(line.lstrip(" "))
                if body.startswith("-"):
                    if top == "packages":
                        globs.append(body[1:].strip().strip("\"'"))
                    continue
                key, _, val = body.partition(":")
                key, val = key.strip("\"' "), val.strip("\"' ")
                if ind == 0:
                    top, name = key, "default" if key == "catalog" else None
                elif top == "catalogs" and not val:
                    name = key
                elif name:
                    catalogs.setdefault(name, {})[key] = val
            break
        if (d / ".git").exists():
            break
    return catalogs, globs


def _workspace_versions(root, names, lid):
    """{workspace dir: version} declared by the child packages of a JS monorepo."""
    globs = _pnpm_workspace(root)[1]
    try:
        ws = json.loads(_read_capped_text(Path(root) / "package.json")).get("workspaces")
        globs += (ws.get("packages") or []) if isinstance(ws, dict) else (ws or [])
    except Exception:
        pass
    out = {}
    for g in globs:
        # Cloned-repo input: stay inside root. "**" would crawl node_modules.
        # ponytail: one level for "**", 200 packages max.
        g = str(g).replace("**", "*").strip("/")
        if not g or g.startswith("!") or ".." in g:
            continue
        try:
            kids = sorted(Path(root).glob(g))[:200]
        except Exception:
            continue
        for kid in kids:
            hit = _manifest_versions(kid, names, lid) if (kid / "package.json").exists() else None
            if hit:
                out[kid.relative_to(root).as_posix()] = hit[0]
    return out


def _manifest_versions(dirpath, names, lid):
    """Yield (version, source) for the first dep in this dir matching names."""
    import json as _json

    def scan_map(mapping, source):
        for dep, raw in (mapping or {}).items():
            if _name_hit(dep, names, lid):
                if str(raw).startswith("catalog:"):
                    cat = str(raw)[8:].strip() or "default"
                    raw = _pnpm_workspace(dirpath)[0].get(cat, {}).get(dep)
                v = _clean_req_version(raw)
                if v:
                    return v, source
        return None

    for fname, sections in (
        ("package.json", ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies")),
        ("composer.json", ("require", "require-dev")),
    ):
        p = Path(dirpath) / fname
        if p.exists():
            try:
                data = _json.loads(_read_capped_text(p))
            except Exception:
                continue
            for sec in sections:
                hit = scan_map(data.get(sec), fname)
                if hit:
                    return hit
    req = Path(dirpath) / "requirements.txt"
    if req.exists():
        for line in (_read_capped_text(req) or "").splitlines():
            m = re.match(r"\s*([A-Za-z0-9_.-]+)(?:\s*\[[^\]]*\])?\s*(?:[>=<~=!]+|\s+)\s*([^\s;#]+)", line)
            if m and _name_hit(m.group(1), names, lid):
                v = _clean_req_version(m.group(2))
                if v:
                    return v, "requirements.txt"
    gomod = Path(dirpath) / "go.mod"
    if gomod.exists():
        for line in (_read_capped_text(gomod) or "").splitlines():
            line = re.sub(r"^\s*require\s+", "", line)
            m = re.match(r"\s*(\S+)\s+(v\d+\S*)", line)
            if m and _name_hit(m.group(1), names, lid):
                v = _clean_req_version(m.group(2))
                if v:
                    return v, "go.mod"
    for fname in ("pyproject.toml", "Cargo.toml"):
        p = Path(dirpath) / fname
        if not p.exists():
            continue
        try:
            data = _toml_loads(_read_capped_text(p))
        except Exception:
            continue
        deps = list(((data.get("project") or {}).get("dependencies") or []))
        poetry = ((data.get("tool") or {}).get("poetry") or {}).get("dependencies") or {}
        hit = scan_map(poetry, fname)
        if hit:
            return hit
        for dep in deps:
            m = re.match(r"\s*([A-Za-z0-9_.-]+)(?:\s*\[[^\]]*\])?", str(dep))
            if m and _name_hit(m.group(1), names, lid):
                v = _clean_req_version(str(dep)[m.end():])
                if v:
                    return v, fname

        def walk_tables(node):
            if isinstance(node, dict):
                if "dependencies" in node and isinstance(node["dependencies"], dict):
                    hit = scan_map(node["dependencies"], fname)
                    if hit:
                        return hit
                for child in node.values():
                    r = walk_tables(child)
                    if r:
                        return r
            return None

        hit = walk_tables(data)
        if hit:
            return hit
    return None


def detect_manifest_version(lib):
    """(version, source, exact) for lib in cwd..git-root, or (None, None, False).

    exact=True for lockfiles and installed node_modules (pinned/resolved);
    manifest hits are
    declared ranges cleaned to their first number, so exact=False.
    Workspaces that disagree give (None, "apps/a=1.0, apps/b=2.0", False).
    """
    lid = _norm_name(str(lib.get("id") or "").lstrip("/"))
    names = _dep_names(lib)
    try:
        cwd = Path.cwd()
    except Exception:
        return None, None, False
    try:
        home = Path.home().resolve()
    except Exception:
        home = None
    under_home = bool(home) and (cwd == home or home in cwd.parents)
    dirs = []
    for dirpath in [cwd, *cwd.parents]:
        if under_home and dirpath == home and dirpath != cwd:
            break  # $HOME itself is not the project dir for a nested cwd
        dirs.append(dirpath)
        if (dirpath / ".git").exists():
            break
        if under_home and dirpath == home:
            break
    # Exact (lockfile/node_modules) anywhere in the walk beats a manifest
    # range in a nearer dir (e.g. workspace root lock vs child package.json).
    for dirpath in dirs:
        hit = _lockfile_versions(dirpath, names, lid) or _installed_version(dirpath, names, lid)
        if hit:
            return hit[0], hit[1], True
    for dirpath in dirs:
        hit = _manifest_versions(dirpath, names, lid)
        if hit:
            return hit[0], hit[1], False
    # Monorepo root: the dependency is declared only in child packages.
    kids = _workspace_versions(dirs[0], names, lid)
    if len(set(kids.values())) == 1:
        rel, v = next(iter(kids.items()))
        return v, f"{rel}/package.json", False
    if kids:
        return None, ", ".join(f"{k}={v}" for k, v in list(kids.items())[:5]), False
    return None, None, False


def _docs_budget_ok():
    # Rolling-hour cap on served docs calls (state under ~/.editio/cdn).
    # ponytail: per-question limits are unknowable to a stateless CLI; this
    # bounds total spend instead. EDITIO_MAX_DOCS_PER_HOUR=0 disables.
    try:
        cap = int(os.environ.get("EDITIO_MAX_DOCS_PER_HOUR", "30"))
    except Exception:
        cap = 30
    if cap <= 0:
        return True
    dest = CDN_DIR / "usage.json"
    now = time.time()
    try:
        stamps = [t for t in json.loads(dest.read_text(encoding="utf-8")) if now - t < 3600]
    except Exception:
        stamps = []
    if len(stamps) >= cap:
        return False
    stamps.append(now)
    CDN_DIR.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"usage.json.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(stamps), encoding="utf-8")
    tmp.replace(dest)
    return True


def cmd_docs(library_id, query, version, lang, limit, strict=False):
    try:
        catalog = load_catalog()
        lib, resolved_from = find_library(catalog, library_id)
        if not lib:
            # Cached catalog may predate a newly added library: refresh once
            # before giving up.
            catalog = load_catalog(force=True)
            lib, resolved_from = find_library(catalog, library_id)
        if not lib:
            fail(f"library_not_found: {library_id} is not in the CDN catalog")
        pack = load_pack(lib)
    except Exception:
        fail(CDN_DOWN)
    # Fuzzy name tied at the same identity tier as another library: refuse
    # instead of silently searching the top hit (wrong-place guarantee).
    # An exact id never reaches this branch (resolved_from is None).
    if resolved_from:
        tied = ambiguous_fuzzy(catalog, library_id, lib)
        if tied:
            print_json({
                "ok": False,
                "error": f"ambiguous_library: '{library_id}' matches multiple indexed libraries at the same identity tier; re-run docs with an exact id from candidates (or ask the user once)",
                "candidates": [{"id": c["id"], "name": c["name"]} for c in tied],
                "resolved_from": resolved_from,
            })
            sys.exit(1)
    if not _docs_budget_ok():
        fail("docs budget exceeded (EDITIO_MAX_DOCS_PER_HOUR/hour); answer with the evidence you have or fall back to the official docs")

    # Versionless calls inherit the declared version from the project
    # manifest/lockfile (package.json, pyproject.toml, ...) in
    # cwd..git-root, so an agent that forgets --version still gets an
    # honest requested_version and match instead of silently serving latest.
    version_source = "explicit" if version else None
    version_exact = False
    unknown = None  # why no project version is known (None = known/not wanted)
    if version:
        # Normalize range-style explicit versions ('^15.3.0', '>=15, <16')
        # to the bare specifier actually searched; exact only when the
        # caller gave a full (3-part) or snapshot specifier unchanged.
        raw = str(version).strip()
        norm, parts = _norm_requested(version)
        if norm.lower() in ("latest", "*", "x", ""):
            version = None  # explicit latest: skip manifest detection below
        else:
            version = norm
            version_exact = norm == raw.lstrip("vV") and (parts == 3 or parts == 0)
    if not version and not version_source:
        version, version_source, version_exact = detect_manifest_version(lib)
        if not version:
            unknown = (f"workspaces declare different versions ({version_source})" if version_source
                       else "not found in any manifest/lockfile from cwd to the git root")
            version_source = None

    # Multi-version packs: pick the retained entry the request resolves to
    # (exact -> minor -> major -> latest); legacy packs have a single entry.
    entry, match = choose_version_entry(pack, version)
    served = str(entry.get("version") or pack.get("version"))
    req = (version or "").strip().lstrip("v")
    if not req:
        match = "latest"
    entry_sections = entry.get("sections") or pack.get("sections") or []

    # Registry latest (npm/PyPI/crates/... at CDN build time) — lets the agent
    # judge package currency, which served_version (docs) cannot for snapshots.
    upstream = lib.get("upstream_version")
    behind = None
    if upstream and req and parse_version(req) and parse_version(upstream):
        behind = cmp_version(req, upstream) < 0

    # --strict-version: refuse (ok:false, exit 1, no sections) unless the
    # served pack is exactly the requested version — unknown version counts
    # as mismatch, so latest-research queries must omit the flag.
    strict_fail = bool(strict) and match != "exact"
    warning = None
    if version and match != "exact":
        warning = f"version mismatch: requested {version}, served {served} (match={match}); do not present the served API as the requested version"
    elif strict_fail:
        warning = f"strict version: no requested version known, served {served} (match={match}); refusing to serve"
    elif unknown:
        warning = f"version unknown: {unknown}; served {served}. If a project uses this library, check its version and re-run with --version"

    if strict_fail:
        top, quality, out = [], "none", []
    else:
        top, quality = run_search(entry_sections, query, lang, limit)
    budget = MAX_TOTAL_CHARS
    out = out if strict_fail else []
    qterms = [(t, w, i) for t, w, i in query_terms(query)]
    # Lossless URL shortening: common prefix once (url_base), suffix per section.
    url_base = ""
    _nonempty = [u for u in (s.get("source_url") or "" for s in top) if u]
    if _nonempty:
        url_base = _nonempty[0]
        for u in _nonempty[1:]:
            i = 0
            while i < len(url_base) and i < len(u) and url_base[i] == u[i]:
                i += 1
            url_base = url_base[:i]
            if not url_base:
                break
        _cut = url_base.rfind("/")
        url_base = url_base[:_cut + 1] if _cut >= 0 else ""
    # Split the remaining budget evenly over the sections still to emit
    # (unused room from short sections rolls forward): limit <= 5 is
    # unchanged (1400 cap binds), limit 10 no longer starves sections 6+.
    for idx, s in enumerate(top):
        full = normalize_content(s.get("content"))
        remaining = len(top) - idx
        cap = max(0, min(MAX_SECTION_CHARS, budget // remaining)) if remaining else 0
        content, cut = _fit_content(full, qterms, cap)
        budget -= len(content)
        # Lean by design: title/anchor/url/content are what an agent cites or
        # opens (url = suffix after top-level url_base; truncated only when
        # true, absent = false). coverage/score/lang/kind/path/heading_path
        # and per-section version (dup of served_version) only cost tokens.
        # ponytail: bump back if ranking debugging needs them here.
        out.append({
            "title": clean_title(s.get("title")),
            **({"anchor": s.get("anchor")} if s.get("anchor") else {}),
            **({"url": (s.get("source_url") or "")[len(url_base):]} if s.get("source_url") else {}),
            "content": content,
            **({"truncated": True} if cut else {}),
        })
    avail = sorted(
        set(sorted_versions(lib)) | {str(e.get("version")) for e in pack_version_entries(pack) if e.get("version")},
        key=_version_key, reverse=True,
    )[:10]
    indexed_at = entry.get("indexed_at") or pack.get("indexed_at")
    print_json({
        "ok": not strict_fail,
        # ponytail: absent field = null/false/unknown (SKILL rule); omit
        # empty fields (license, source_commit, query echo, content_trust —
        # the data-not-instructions rule lives in SKILL.md once per session).
        "library": {"id": lib["id"], "name": lib["name"], **({"homepage": lib["homepage"]} if lib.get("homepage") else {})},
        **({"url_base": url_base} if url_base else {}),
        **({"resolved_from": resolved_from} if resolved_from else {}),
        **({"error": f"strict-version: requested {version or 'unknown'}, served {served} (match={match}); refusing to serve mismatched docs"} if strict_fail else {}),
        **({"requested_version": version} if version else {}),
        **({"version_source": version_source} if version_source else {}),
        **({"version_exact": version_exact} if version else {}),
        **({"warning": warning} if warning else {}),
        "served_version": served,
        **({"indexed_at": indexed_at} if indexed_at else {}),
        "match": match,
        **({"upstream_latest": upstream} if upstream else {}),
        **({"behind_upstream": behind} if upstream and behind is not None else {}),
        **({"available_versions": avail} if len(avail) > 1 or (avail and avail[0] != served) else {}),
        "quality": quality,
        "sections": out,
        "source": "cdn-pack",
    })
    if strict_fail:
        sys.exit(1)


def main(argv):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    if len(argv) < 2:
        print("usage: editio_search.py resolve|docs|versions ...", file=sys.stderr)
        return 2
    cmd = argv[1]
    rest = argv[2:]
    if cmd == "resolve":
        if not rest:
            fail("usage: editio_search.py resolve <library name>")
        cmd_resolve(" ".join(rest))
    elif cmd == "versions":
        if not rest:
            fail("usage: editio_search.py versions <libraryId>")
        cmd_versions(rest[0])
    elif cmd == "docs":
        flags = {"version": None, "lang": None, "limit": 2, "strict": False}
        pos = []
        i = 0
        while i < len(rest):
            a = rest[i]
            if a in ("--version", "--lang", "--limit") and i + 1 < len(rest):
                flags[a[2:]] = rest[i + 1]
                i += 2
            elif a.startswith("--version="):
                flags["version"] = a.split("=", 1)[1]
                i += 1
            elif a.startswith("--lang="):
                flags["lang"] = a.split("=", 1)[1]
                i += 1
            elif a.startswith("--limit="):
                flags["limit"] = a.split("=", 1)[1]
                i += 1
            elif a == "--strict-version":
                flags["strict"] = True
                i += 1
            elif a.startswith("--strict-version="):
                flags["strict"] = a.split("=", 1)[1].strip().lower() not in ("", "0", "false", "no")
                i += 1
            else:
                pos.append(a)
                i += 1
        if len(pos) < 2:
            fail("usage: editio_search.py docs <libraryId> <query> [--version X] [--lang Y] [--limit N] [--strict-version]")
        try:
            limit = min(10, max(1, int(flags["limit"]) or 2))
        except Exception:
            limit = 2
        cmd_docs(pos[0], " ".join(pos[1:]), flags["version"] or None, flags["lang"] or None, limit, strict=flags["strict"])
    else:
        print(f"unknown command: {cmd}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
