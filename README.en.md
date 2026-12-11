# editio — English quickstart

<p align="center">
  <a href="README.md#english"><img alt="English" src="https://img.shields.io/badge/EN-English-2ea44f?style=for-the-badge"></a>
  <a href="README.md#turkce"><img alt="Türkçe" src="https://img.shields.io/badge/TR-T%C3%BCrk%C3%A7e-d73a49?style=for-the-badge"></a>
</p>

Version-aware documentation for AI agents. The agent states the version it
runs against; editio returns sections from that version's indexed snapshot —
it never silently serves `latest` as if it were the requested version.

There is **no public API**. The skill script searches static CDN packs
(`https://editiocdn.dots.net.tr`) locally; the `editio` CLI only installs the
skill. Full operations/backend documentation: [README.md](README.md) (Turkish).

## Install

The repository is currently private and the package is not on npm, so use a
tarball today:

```bash
npm pack && npm i -g ./editio-1.0.0.tgz   # today
# npm i -g github:DOTS-Dev-Org/editio    # once the repo is public
# npm i -g editio                         # after npm publish

editio setup                              # installs the skill for claude/opencode/cursor/agents
```

`editio setup` copies `SKILL.md` + `scripts/editio_search.py` into each
agent's skills/rules directory and prints every installed path.

## Use (via the installed skill, not the CLI)

```bash
python3 <skill-dir>/scripts/editio_search.py resolve "next.js"
# -> libraries[].id, e.g. /vercel/next.js

python3 <skill-dir>/scripts/editio_search.py docs "/vercel/next.js" "proxy middleware" --limit 5
python3 <skill-dir>/scripts/editio_search.py versions "/vercel/next.js"
```

On Windows use `python` instead of `python3` (check with `--version` first).

## Rules the agent must follow

- `docs` responses carry `requested_version`, `served_version`, and `match`
  (`exact|minor|major|latest`). If `match` is not `exact`, the agent must tell
  the user which version was actually served.
- `quality: weak|none` (or empty `sections`) means the index probably does
  not cover the topic — fall back to the official docs, never invent an API.
- One indexed version per library. Content without a release tag is labelled
  `snapshot-<commit>` — do not present a snapshot as a release version.
- The corpus is English. Translate non-English intent into short English
  keywords (API names + intent words) before searching.
- `--lang` filters by **code** language (e.g. `ts`, `js`), not natural language.

## Coverage and limits

- CDN catalog: **118 libraries** (~130K sections). `docs-sources.json` lists
  121 sources; `/cloudflare/d1`, `/cloudflare/kv`, and `/cloudflare/r2` are
  not indexed/published yet and will not resolve.
- No Go stdlib reference (`http.HandleFunc` returns `quality: weak`); Rust
  coverage is guide/README level — signature lookups fall back to docs.rs.
- Support: <supporteditio@dots.net.tr>

See [`cli/skills/editio/SKILL.md`](cli/skills/editio/SKILL.md) for the full
agent instructions.
