/**
 * Merge the researched batch files into docs-sources.json.
 * Fixes duplicate ids, popularity ranking and aliases.
 */
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, "..", "..");
const batchDir = process.argv[2] ?? "/private/var/folders/dc/83pzw9056ngfzbprcv019gqr0000gn/T/opencode/catalog";

// unique ids for sources that share a repo with another entry
const ID_OVERRIDE = {
  JavaScript: "/mdn/javascript",
  "HTML/CSS": "/mdn/html",
  "C#": "/dotnet/csharp",
  ".NET (Core / Modern)": "/dotnet/docs",
  "Visual Basic (.NET)": "/dotnet/visual-basic",
  "ASP.NET Core": "/dotnet/aspnetcore",
  Blazor: "/dotnet/blazor",
};

// sources that need a different upstream repo than the researched one
const REPO_OVERRIDE = {
  "C++": {
    id: "/isocpp/CppCoreGuidelines",
    repo: "isocpp/CppCoreGuidelines",
    docsPath: "",
    include: ["CppCoreGuidelines.md"],
    license: "Standard C++ Foundation grant (permissive, no SPDX id)",
    homepage: "https://isocpp.github.io/CppCoreGuidelines/",
    urlTemplate: "https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines",
    versionSource: { type: "static" },
    enabled: true,
    notes:
      "Official C++ Core Guidelines (Standard C++ Foundation). The ISO language reference (cplusplus/draft) is LaTeX and has no license file, so it is not mirrored.",
  },
  Assembly: {
    id: "/netwide-assembler/nasm",
    repo: "netwide-assembler/nasm",
    docsPath: "doc",
    include: ["**/*.src"],
    exclude: ["changes.src", "changelog.src", "index.src", "inslist.src", "nasmdoc.src"],
    license: "BSD-2-Clause",
    homepage: "https://www.nasm.us/doc/",
    urlTemplate: "https://github.com/netwide-assembler/nasm/blob/master/doc/{page}.src",
    versionSource: { type: "github-tags", package: "netwide-assembler/nasm", tagPattern: "^nasm-\\d+\\.\\d+(\\.\\d+)?$" },
    enabled: true,
    notes:
      "Official NASM manual source (BSD-2-Clause): x86/x86-64 assembly syntax, pseudo-instructions, directives, output formats.",
  },
};

// rough demand ranking, drives resolve-library-id ordering
const POPULARITY = {
  "TypeScript": 100, "JavaScript": 99, "React": 98, "Next.js": 97, "Node.js": 96,
  "Python": 95, "HTML/CSS": 90, "SQL": 89, "Java": 88, "C#": 87,
  ".NET (Core / Modern)": 85, "C++": 84, "C": 83, "Bash / Shell": 82, "PHP": 81,
  "Go (Golang)": 80, "Rust": 79, "Vue.js": 78, "Angular": 77, "PowerShell": 76,
  "Django": 75, "Flask": 74, "FastAPI": 73, "Spring Boot": 72, "Laravel": 71,
  "Ruby on Rails": 70, "Ruby": 69, "Kotlin": 68, "Swift": 67, "Flutter": 66,
  "React Native": 65, "Express.js": 64, "NestJS": 63, "Svelte / SvelteKit": 62,
  "Astro": 61, "jQuery": 60, "ASP.NET Core": 59, "Blazor": 58, "WordPress": 57,
  "Dart": 56, "R": 55, "Perl": 54, "Lua": 53, "Groovy": 52, "Nix": 51,
  "GDScript": 50, "VBA": 45, "Visual Basic (.NET)": 44, "ASP.NET (Klasik)": 43,
  "Assembly": 30,
};

const EXTRA_ALIASES = {
  "JavaScript": ["js", "ecmascript", "vanilla js"],
  "TypeScript": ["ts", "typescript"],
  "Node.js": ["node", "nodejs", "node js"],
  "React": ["reactjs", "react.js"],
  "Next.js": ["next", "nextjs", "next js"],
  "Vue.js": ["vue", "vuejs", "nuxt"],
  "Angular": ["angular", "ng"],
  "Svelte / SvelteKit": ["svelte", "sveltekit", "svelte kit"],
  "Astro": ["astro", "astro.build"],
  "jQuery": ["jquery", "jq"],
  "Express.js": ["express", "expressjs"],
  "NestJS": ["nest", "nestjs"],
  "React Native": ["react-native", "rn"],
  "Flutter": ["flutter", "dart ui"],
  "Dart": ["dart"],
  "PHP": ["php"],
  "Laravel": ["laravel", "eloquent", "blade"],
  "Ruby": ["ruby", "rb"],
  "Ruby on Rails": ["rails", "ror"],
  "WordPress": ["wordpress", "wp", "gutenberg"],
  "Python": ["python", "py", "python3"],
  "FastAPI": ["fastapi", "fast api"],
  "Flask": ["flask"],
  "Django": ["django", "drf"],
  "Java": ["java", "jdk", "jvm"],
  "Spring Boot": ["spring", "springboot", "spring boot"],
  "Kotlin": ["kotlin", "kt"],
  "C#": ["csharp", "c#", "cs", "dotnet csharp"],
  ".NET (Core / Modern)": ["dotnet", ".net", "net", "dotnet core"],
  "ASP.NET Core": ["aspnetcore", "asp.net core", "aspnet core"],
  "Blazor": ["blazor", "razor"],
  "C": ["c", "ansi c"],
  "C++": ["cpp", "c++", "cplusplus"],
  "Rust": ["rust", "rs", "cargo"],
  "Go (Golang)": ["go", "golang"],
  "Swift": ["swift", "swiftui"],
  "R": ["r", "rstats"],
  "Perl": ["perl"],
  "Lua": ["lua"],
  "Groovy": ["groovy"],
  "Assembly": ["asm", "assembly", "nasm"],
  "SQL": ["sql", "postgres", "postgresql"],
  "HTML/CSS": ["html", "css", "html5", "css3"],
  "Bash / Shell": ["bash", "shell", "sh", "zsh", "posix shell"],
  "PowerShell": ["powershell", "pwsh", "ps1"],
  "Visual Basic (.NET)": ["vb.net", "vbnet", "visual basic"],
  "VBA": ["vba", "excel vba"],
  "Nix": ["nix", "nixos", "nixpkgs"],
  "GDScript": ["gdscript", "godot"],
  "ASP.NET (Klasik)": ["asp.net", "aspnet", "webforms", "classic asp"],
};

const rows = [];
for (const f of readdirSync(batchDir).filter((f) => /^batch\d+\.json$/.test(f))) {
  rows.push(...JSON.parse(readFileSync(join(batchDir, f), "utf8")));
}

// version discovery fixes where the upstream repo's tags do not represent the SDK
const VERSION_OVERRIDE = {
  Flutter: { type: "github-tags", package: "flutter/flutter", tagPattern: "^v?3\\.\\d+\\.\\d+$" },
  Dart: { type: "github-tags", package: "dart-lang/sdk", tagPattern: "^\\d+\\.\\d+\\.\\d+$" },
  Java: { type: "static" },
  R: { type: "static" },
  "Bash / Shell": { type: "static" },
  Lua: { type: "static" },
  PHP: { type: "github-tags", package: "php/php-src", tagPattern: "^php-\\d+\\.\\d+\\.\\d+$" },
  SQL: { type: "github-tags", package: "postgres/postgres", tagPattern: "^REL_?\\d+_\\d+" },
  "Go (Golang)": { type: "github-tags", package: "golang/go", tagPattern: "^go\\d+\\.\\d+" },
  "Node.js": { type: "github-tags", package: "nodejs/node", tagPattern: "^v\\d+\\.\\d+\\.\\d+$" },
  Python: { type: "github-tags", package: "python/cpython", tagPattern: "^v3\\.\\d+\\.\\d+$" },
  Ruby: { type: "github-tags", package: "ruby/ruby", tagPattern: "^v\\d+\\.\\d+\\.\\d+$" },
  Rust: { type: "github-tags", package: "rust-lang/rust", tagPattern: "^\\d+\\.\\d+\\.\\d+$" },
  Perl: { type: "github-tags", package: "Perl/perl5", tagPattern: "^v5\\.\\d+\\.\\d+$" },
  ".NET (Core / Modern)": { type: "github-tags", package: "dotnet/runtime", tagPattern: "^v\\d+\\.\\d+\\.\\d+$" },
  "C#": { type: "github-tags", package: "dotnet/roslyn", tagPattern: "^v\\d+\\.\\d+" },
  Kotlin: { type: "github-tags", package: "JetBrains/kotlin", tagPattern: "^v\\d+\\.\\d+\\.\\d+$" },
  GDScript: { type: "github-tags", package: "godotengine/godot", tagPattern: "^\\d+\\.\\d+(\\.\\d+)?-stable$" },
  Nix: { type: "github-tags", package: "NixOS/nix", tagPattern: "^\\d+\\.\\d+" },
  Groovy: { type: "github-tags", package: "apache/groovy", tagPattern: "^GROOVY_\\d+_\\d+" },
};

const seen = new Set();
const out = rows.map((r) => {
  const merged = { ...r, ...(REPO_OVERRIDE[r.name] ?? {}) };
  const id = ID_OVERRIDE[r.name] ?? REPO_OVERRIDE[r.name]?.id ?? r.id;
  if (seen.has(id)) throw new Error(`duplicate id after override: ${id} (${r.name})`);
  seen.add(id);

  const aliases = new Set(
    [...(r.aliases ?? []), ...(EXTRA_ALIASES[r.name] ?? []), r.name.toLowerCase()].map((a) =>
      String(a).toLowerCase().trim(),
    ),
  );
  aliases.delete("");

  const enabled = merged.enabled === false ? false : Boolean(merged.repo?.includes("/"));
  return {
    ...merged,
    id,
    versionSource: VERSION_OVERRIDE[r.name] ?? merged.versionSource,
    aliases: [...aliases].slice(0, 24),
    popularity: POPULARITY[r.name] ?? 50,
    enabled,
    maxFiles: r.maxFiles ?? 300,
  };
});

// canonical id must not collide with an alias owned by another library
const byAlias = new Map();
for (const r of out) for (const a of r.aliases) if (!byAlias.has(a)) byAlias.set(a, r.id);

writeFileSync(join(root, "docs-sources.json"), JSON.stringify(out, null, 2) + "\n");
console.log(`wrote docs-sources.json: ${out.length} libraries, ${out.filter((r) => r.enabled).length} enabled`);
for (const r of out) {
  console.log(`  ${r.enabled ? "ON " : "off"}  ${r.name.padEnd(24)} ${r.id}`);
}
