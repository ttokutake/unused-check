# unused-check（試作）

Rust 試作の [CI 判定と理由付き除外](prototype/README.md#confidence-based-ci-preview)では、未除外の未使用候補や静的な未解決 import があれば失敗します。動的参照だけでは失敗しません。製品版の JS コマンドは従来どおりです。

A standalone, read-only, evidence-based static analyzer for pnpm + Vite repositories. The goal is an independent alternative to Knip rather than a wrapper. Knip is currently only a development comparison reference; it is not used by the analyzer.

## Design and rollout

- Start with pnpm, TypeScript/JavaScript, and Vite projects. GitHub Actions and Cloudflare are independently disableable adapters; keep their assumptions out of the core.
- Begin from actual entry points: HTML, scripts, tests, triggered workflows, reachable reusable workflows, worker entry points, build outputs mapped to their source.
- Follow imports, CSS imports/URLs, images, fonts, icons, manifests and static asset paths. A copied public asset is not automatically a used asset.
- Report unreferenced files even when dynamic references or custom generators remain uncertain. Distinguish lower-confidence suspects from static-only candidates; report the unresolved references separately. Never delete files automatically.
- Explicit exceptions: repository-relative paths/globs in the tracked `.unused-check-ignore` file, a leading source comment `// unused-check:ignore-file <reason>` (CSS/HTML/shell equivalent supported), or the existing `unused-check:keep <reason>` manual entry. Ignored files remain graph entry points so their dependencies are traversed. Unmatched, malformed and duplicate patterns produce diagnostics. The legacy comment `unused-check:ignore` still suppresses the file and produces a migration diagnostic. File ignores suppress dynamic diagnostics originating in that file, not other files.
- Run locally and in CI without building or running target-project scripts, fetching services, or accessing secrets. Use stable JSON diagnostics and human-readable summaries once CLI matures.

## Parity target (not all implemented)

| Area | Current prototype | Required before replacement |
| --- | --- | --- |
| Unused files and assets | Reachability for common script, HTML, CSS, manifest, image/font references | Support nested Vite roots, computed aliases and more dynamic patterns; every tracked regular file is a candidate |
| Imports and dependencies | Observed imports, unused/unlisted candidates, recognized tool binaries, ambient types, catalog/workspace declarations | Full workspace resolution and root discovery, arbitrary plugin binaries, production/dev separation, package exports/subpaths |
| Exports and members | Unused export/type candidates, named/default re-export graph, duplicate alias detection and semantic enum/namespace member analysis | Additional semantic reference, runtime consumer and public package API cases |
| Cycles | Runtime import SCC prototype | Accurate type-only and runtime resolution |
| Framework/tool entry points | Initial script/test, Vite, GitHub Actions, Wrangler | Comprehensive supported-tool fixtures, configuration parsing and plugins |
| Workspace and production modes | pnpm catalog/workspace checks, local workspace package subpaths, per-package dependencies and TS path aliases | Full monorepo graph and resolution, runtime vs development |
| CLI and CI | JSON report; opt-in asset and dynamic strict modes | Stable issue codes, actionable text, exit codes, deterministic results; no automatic deletion |

Compare representative pnpm + Vite projects and synthetic fixtures read-only; verify discrepancies before replacing any existing check. No automated deletion.

## Prototype run

`pnpm install --frozen-lockfile`, then `pnpm test`. From an inspected Git checkout run Node on this project's `src/cli.mjs` (the CLI reads the checkout's Git-tracked paths). The experimental output is not yet a production gate. `unusedSuspects` contains every currently unreferenced candidate regardless of unresolved references, with confidence details in `candidates` and `uncertain`. `--strict-assets` fails on all unused suspects and invalid ignore patterns; `--strict-dynamic` also fails on unsuppressed unresolved references.

The package is private (not published to npm) while the initial compatibility checks mature. The reference comparison runs separately with pnpm test:parity; Knip is a development-only dependency. Tooling requirements and pinned versions are in package.json and the lockfile.

## Reading file evidence

- `assets.used[path]` traces a reachable file back to its entry. For a root Vite config, the analyzer reads static default exports and simple `defineConfig` callbacks without executing them. String aliases apply to imports, CSS URLs and positive globs. A custom `publicDir`, including `false`, overrides the default. An explicit analyzer setting takes precedence.
- HTML icon links, CSS URLs, Vite imports and Worker file reads can each supply an icon trace. Web manifests and HTML-linked JSON manifests also supply icon paths, including shortcut icons. A filename such as `favicon.ico` alone supplies no evidence. Review implicit browser requests and external consumers before removing an icon.
- `assets.possibleBrowserFallbacks` separates two possible implicit requests from both confirmed references and unused suspects. A reachable HTML page must lack the corresponding icon link, and the exact file must be at the root of the detected [Vite public directory](https://vite.dev/guide/assets#the-public-directory). This covers [HTML favicon lookup](https://html.spec.whatwg.org/multipage/links.html#rel-icon) at `/favicon.ico` and [Apple home screen lookup](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/ConfiguringWebApplications/ConfiguringWebApplications.html) at `/apple-touch-icon.png`. Size variants, non-root deployments and server rewrites need manual review. Shipping a file in a build does not demonstrate a network request or measure transferred bytes.
- For a simple root `vite build` script, `assets.unresolved[].possibleBuild` identifies reads consistent with the configured output directory. Evidence can include literal loop targets, a template prefix or a Node directory entry's parent and name. A prefix can still contain runtime traversal. The analyzer neither runs the build nor assumes that outputs exist, and these warnings still count in strict dynamic mode.
- A recursive `cpSync` into the configured public directory can link an absolute URL to the tracked source. The trace names the config line. This describes a possible build path across modes. Files in the copied directory still need a consumer.
- `assets.resolvedReads` records tracked targets identified from literals, local constants and simple Node path expressions, assuming the checkout root as the working directory. `assets.optionalReads` records untracked targets behind a matching `existsSync` conditional. This says nothing about whether an untracked file exists on disk.
- A single conditional interpolation can contribute a literal output path to `possibleBuild.targets`. For a local arrow helper, `possibleArguments` records relative filename literals from direct callers. The working directory may change, so these hints leave the read unresolved.
- Dynamic Node reads can include `existsSyncLine` for a matching positive guard on a local constant or its template. `runtimeOrigin` identifies a possible temporary directory, runner path, Playwright download or test output. A local helper's final shorthand return can provide a directory hint even though later mutation is possible.
- `possibleWriters` lists reachable Node writes and appends whose single-variable templates share a literal directory and compatible filename prefixes and suffixes. Variable values and execution order may differ. These hints leave reads unresolved and never mark matching files as used. The analyzer does not inspect environment values or open generated output to verify a match.
- A one-argument `new URL(value)` needs an absolute URL. Dynamic calls of this form appear in `assets.runtimeUrls` with their entry trace, outside the relative-path checks in `--strict-dynamic`. This does not determine the URL scheme or whether the resource exists. Module-relative URLs and imports follow simple local string constants. For a dynamic import of a module-relative URL via `.href`, `possibleGenerators` lists reachable Node `writeFileSync` calls with a matching literal path. Execution order remains unknown and the import stays unresolved.
- Workspace exports honor exact subpaths, including null exclusions, before wildcard patterns. A public entry does not automatically make every export and enum member of its internal imports public.
- `assets.unresolved` includes the reachable path and, for dynamic calls, the line and argument expression. Runtime inputs, generated names and paths passed across functions can remain unknown. Review `possibleDynamicReferences` before acting on any suspect. Regex aliases, arbitrary config functions and generated build trees are outside this analysis.

## Bounded references and comparison

- For an inline array of at most 128 string-valued records followed by `.map`, the analyzer can combine fields, local constants, strict string comparisons, conditional suffixes and templates. It traces direct file reads and one local helper call. Look for `mapLine`, `viaLine` and the read location in `assets.resolvedReads`. A helper may have other callers, so its dynamic argument remains visible. Unknown inputs do not mark every matching file as used.
- A `for...of` loop over up to 128 inline strings or tuples can supply file paths via simple const bindings. `loopLine` identifies the loop. Rows stay paired. A partially resolved read still produces a warning.
- With Cloudflare analysis enabled, `assets.runtimeBindings` connects a Miniflare Durable Object to the Vite SSR entry supplying the same worker's single bundled module. Only an explicitly exported class at that entry consumes the matching name. An unrelated string alone remains a possible consumer. External worker bindings, arbitrary build pipelines and computed module lists need manual review.
- `pnpm test:parity` compares isolated fixtures with Knip, including workspace enum members, Vite HTML and Playwright test entries. For a real project use `pnpm compare:knip /path/to/trusted-copy` after a frozen install in a disposable copy. Knip plugins can execute project configuration and write generated files. Keep credentials out of the copy, inspect the configuration first, and treat plugin load failures as an incomplete comparison. The standalone analyzer does not invoke Knip.

## Reviewing export and dependency findings

- A function can have an unused export and still have callers inside its module. For directly exported functions, `localCallLines` shows direct calls in that file outside the function body. Review the export separately from the implementation. Missing line evidence does not prove there are no callers.
- `usedDependencies[].refs` distinguishes imports, package resolution, script binaries and literal child-process calls. The module specifier can point to a package subpath used only during a build.
- `externalBinaries` records recognized platform commands and tools run from the runner's temporary directory. It does not verify that a command is installed. Explicit package invocations such as `pnpm exec` are checked against dependency declarations.
- Shell analysis handles common quotes, comments, pipelines, command substitutions and control flow without executing scripts. Arithmetic expansions skip operands and retain nested command substitutions. Simple here-document bodies are treated as data. Expansions inside those bodies, computed commands, complex wrappers and shell-specific syntax may need manual review. Compare the configured entry and project paths before interpreting differences with Knip.

## Knip issue coverage

The [official issue types](https://knip.dev/reference/issue-types) below are compared by finding, including separate dependency groups. **Verified** means the named [parity fixture](test/parity.test.mjs) asserts the same finding in both tools. The [local tests](test/graph.test.mjs) also exercise shadowing, dynamic keys, overloads and type-only imports. Namespace and cycle comparisons explicitly request the corresponding Knip categories. These checks do not establish complete compatibility. Run `pnpm test` and `pnpm test:parity` from a frozen install. Fixture names below are searchable prefixes.

| Issue | Status | Fixture | CLI evidence and limits |
| --- | --- | --- | --- |
| files | Verified | independent checker agrees | `assets.unusedSuspects` includes non-code assets beyond Knip's project scope |
| subpaths | Verified | exact package imports | `assets.unusedSubpaths` covers exact local `imports` keys. Wildcards, conditional maps and external redirects remain unsupported |
| dependencies | Verified | independent checker agrees | `dependencies.unusedDependencyCandidates` by group |
| devDependencies | Verified | Knip comparison includes local-only | Same field, default mode only |
| optionalPeerDependencies | Verified | pnpm catalogs | `dependencies.referencedOptionalPeers` reports imported optional peers. Unreferenced optional peers are allowed |
| unlisted | Verified | pnpm catalogs | `dependencies.unlistedDependencies` for direct package imports |
| binaries | Verified | Knip comparison includes local-only | `dependencies.unlistedBinaryCandidates` for literal commands. Platform tool policies can differ |
| catalog | Verified | pnpm catalogs | `dependencies.unusedCatalogEntries` checks pnpm default and named catalog declarations against workspace package dependency groups |
| catalogReferences | Verified | pnpm catalogs | `dependencies.catalogIssues` includes missing entries with namespace. Non-manifest references such as overrides need review |
| unresolved | Verified | pnpm catalogs | `modules.unresolvedImportCandidates` covers a missing relative module |
| exports | Verified | SVG components | `exports.unusedExports` on reachable modules |
| types | Verified | named types | `exports.unusedTypes` for a named interface |
| nsExports | Verified | namespace arguments | `exports.nsExports` for whole namespace arguments with no static member access. Computed keys conservatively preserve all members |
| nsTypes | Verified | namespace arguments | `exports.nsTypes` separates type candidates for the same argument and records the call site. Indirect namespace escapes remain conservative |
| enumMembers | Verified | Knip comparison covers enum | `members.enumMembers` for a workspace import |
| namespaceMembers | Verified | named types | `members.namespaceMembers` for an exported TypeScript namespace |
| duplicates | Verified | duplicate default symbols | `exports.duplicateAliases` pairs a direct named declaration with a default assignment. Other local aliases stay in `sameSymbolAliases`. Cross-module aliases are unverified |
| cycles | Verified | duplicate default symbols | `modules.runtimeCycles` identifies a two-file runtime cycle and excludes inline type-only imports. Components may contain multiple cycle paths. Severity and path enumeration can differ |

When GitHub Actions analysis is enabled, a direct local call passing a path joined under a `RUNNER_TEMP` field can add `possibleCallers` to a dynamic read. The field may belong to a function parameter. A direct or destructured `process.env.GITHUB_EVENT_PATH` can supply a `runtimeOrigin`. Neither hint reads the environment or suppresses warnings.

The [isolated Rust experiment](prototype/README.md) compares a static module graph and tests opt-in project discovery. The JS CLI remains the production candidate.
