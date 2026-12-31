# Native graph experiment

This developer-only probe takes explicit repository-relative entry paths. It reads Git-tracked JS, JSX, TS, TSX, MJS, CJS, MTS and CTS under `src/`. It follows static relative ESM imports (including types) and re-exports, trying exact paths, extensions and directory indexes in that order. The result contains sorted, deduplicated file edges and unreachable source paths. Exit codes are 0 for no unreachable files, 1 for candidates and 2 for input or parser errors. The experiment assumes a trusted, case-correct checkout with ordinary UTF-8 filenames and no links.

The existing JS CLI remains the reference for full analysis. `reference.mjs` is a smaller TypeScript parser control for this experiment. Each side parses a reachable file once. The Rust side reads Oxc's module record and uses Oxc Resolver against an in-memory index of tracked paths. A shared resolution contract keeps the trial limited to tracked paths. Missing targets, packages, dynamic imports, CommonJS calls, TypeScript aliases and Vite transformations are out of scope. In this explicit-entry mode neither probe discovers test, HTML or Worker entries, interprets ignores, nor reports the other Knip categories. Never delete files based on this output.

## Reproduce

From the project root after installing JS dependencies, use these commands.

```sh
cargo build --locked --manifest-path prototype/Cargo.toml
node --test prototype/test.mjs
cargo build --release --locked --manifest-path prototype/Cargo.toml
repo=$PWD
# In the root of an isolated Git checkout with a tracked src/main.ts
node "$repo/prototype/reference.mjs" src/main.ts
"$repo/prototype/target/release/unused-check-probe" src/main.ts
```

The test compares both implementations and a staged launcher on a cycle, a type import, directory resolution, an orphan, a connected file, a missing entry and invalid syntax. It also checks failure when the platform package is absent. The experiment uses Cargo's default target directory unless `CARGO_TARGET_DIR` is set.

## Profile before porting

A temporary instrumented copy of the full JS CLI measured seven isolated checkouts on Linux x64. Median time through JSON formatting was 2,110 ms. Node startup and module loading accounted for 448 ms. Median phase times were 514 ms for the asset graph, 130 ms for imports, 231 ms for exports, 15 ms for dependency checks and 746 ms for semantic member checks. Medians are independent. Timers around explicit TypeScript calls measured 429 ms for source creation (125 calls, 62 distinct filename strings), 178 ms for program creation and 45 ms for resolution. Timed synchronous file reads and metadata calls totaled 40 ms. These nested timings overlap the phases and omit internal compiler calls. Absolute and relative spellings can identify the same file.

The next JS control should reuse immutable parsed sources where safe and cache resolution by importer and compiler settings. Avoid sharing mutable bound nodes between incompatible programs. TypeScript type-level behavior still needs an independent parity check.

## Measurement

The table compares **only the static graph slice**. It includes process startup, Git enumeration, source reads, parsing, resolution, traversal and JSON output. All runs used the same Linux x64 host and release binary. Each cell is median cold ms / median warm ms / maximum RSS MiB. A small native parent used a monotonic clock and Linux `wait4`. RSS is a process high-water mark, not the sum of simultaneous launcher and child memory. Each cold sample requested source page eviction with `POSIX_FADV_DONTNEED`. OS metadata, executable and library caches could remain warm. Warm runs are also fresh processes. Three cold and three warm launches per command alternated with rotating command order. This is exploratory, especially for short processes.

| Case | Edges | Unreachable | TS control | Rust | Node + Rust |
| --- | ---: | ---: | ---: | ---: | ---: |
| App 1 | 10 | 0 | 546.3 / 567.8 / 106.1 | 8.0 / 7.9 / 4.2 | 67.8 / 63.0 / 29.3 |
| App 2 | 1 | 0 | 474.5 / 647.1 / 101.6 | 8.6 / 6.8 / 4.2 | 62.0 / 96.9 / 29.4 |
| App 3 | 55 | 8 | 564.7 / 551.2 / 106.5 | 10.9 / 6.3 / 4.0 | 66.7 / 62.2 / 29.3 |
| App 4 | 22 | 4 | 523.7 / 603.0 / 109.7 | 9.2 / 11.6 / 4.2 | 83.9 / 81.9 / 29.2 |
| App 5 | 2 | 0 | 501.5 / 505.5 / 102.1 | 6.0 / 6.0 / 4.0 | 68.6 / 63.1 / 29.4 |
| App 6 | 3 | 9 | 522.7 / 505.1 / 101.6 | 9.8 / 7.3 / 4.0 | 69.3 / 94.6 / 29.4 |
| App 7 | 5 | 4 | 593.0 / 559.4 / 105.5 | 6.8 / 11.9 / 4.0 | 84.9 / 66.8 / 29.3 |
| 100 files | 98 | 1 | 452.8 / 500.3 / 95.1 | 16.7 / 6.2 / 3.9 | 81.5 / 61.0 / 29.3 |
| 1000 files | 998 | 1 | 978.4 / 696.6 / 112.4 | 310.9 / 25.2 / 4.8 | 300.9 / 79.9 / 29.3 |
| 5000 files | 4998 | 1 | 2764.1 / 1127.6 / 117.0 | 1550.8 / 128.3 / 9.1 | 1573.4 / 162.8 / 29.4 |

Each app used a fixed local checkout and its primary HTML module as the only entry. The synthetic chains use tracked paths `src/m00000.ts` through `src/m{N-1}.ts` with five-digit indices. Each file declares `export const v{i}:number={i};`. Files before index N−2 also re-export the next module via an extensionless relative path. Entry zero reaches N−1 files and N−2 edges. The last file is isolated.

The three commands returned identical JSON and statuses for all inputs. The synthetic oracle found exactly the single orphan at each size. Adding a tracked isolated TS file to each app and then importing it from the entry produced the expected path deltas in all seven cases. No false positives or misses occurred against the bounded oracle. Against the full JS baseline, the single-entry probes report **25 additional paths** in four apps, including tests and additional runtime entries. Four baseline and four linked cases consequently exit 1 instead of 0. There are no known missed injected orphans. This comparison cannot establish recall for unknown real-world defects.

## Project mode

Run the release binary from a trusted checkout root with `--project`. This separate experiment reads tracked UTF-8 source and configuration without running project scripts or loading packages. The JSON includes root reasons, reachable edges as [source, target, reason], sorted unused paths, and dynamic warnings as [file, line, reason]. Follow edges from a root for evidence. Exit 1 covers candidates and ignore diagnostics. Add `--strict-dynamic` to fail on unresolved warnings. Invalid input exits 2.

* Discover index.html, Vite config, package main/bin, simple node/tsx scripts, Vitest scopes, Playwright testDir, documented Node commands, and adjacent ambient declarations for a literal TypeScript *.ts include.
* Read direct Node commands in simple quoted, folded or literal workflow `run` scalars and Wrangler JSON/JSONC main independently. Use `--no-actions` or `--no-cloudflare` to disable that discovery. A named import at the start of a writeFileSync template targeting the configured Worker resolves from the output path.
* Oxc semantic bindings distinguish global require/URL and named Node fs imports from local functions. Follow simple const imports, CSS URLs and imports, quoted HTML links, manifest icons, service worker registration and a narrow Vite publicDir copy convention. A build reference does not prove a network request.
* A positive path or simple *, ** or ? pattern in `.unused-check-ignore` or a leading `unused-check:ignore-file` directive in a parsed comment makes a manual root. Its dependencies stay reachable. Its warnings move to suppressed. Invalid, duplicate and unmatched patterns produce diagnostics.

Every Git-tracked path now enters the candidate set. Root metadata follows explicit repository conventions. Nested documents, script commands and TypeScript declaration includes need a reachable parent. Asset contents such as images and binaries are never opened. Disabling integration discovery can also leave its configuration files in the candidate set.

A single literal Vite glob supports relative or root paths and simple wildcards. Literal for-of tuples and object arrays passed to map are evaluated one row at a time. Conditions, concatenation and templates use Oxc symbol identities. The evaluator caps arrays at 128 rows, each expression at 64 steps and generated paths at 4096 bytes. A missing target or unknown row keeps the dynamic warning. A direct copy helper can provide edges while retaining a warning for other callers.

Configuration and asset patterns are partial. Complex shell/YAML, Vitest excludes, conditional builds, HTML/CSS escapes, browser fallback icons, nested build configurations, globs, runtime origins and generator provenance still need work. A matched pattern may overstate reachability. Unsupported references can leave live files in the candidate list. The diagnostic comparisons below cover selected cases in each category.

### Comparison with the full JS CLI

The same seven snapshots were checked offline with `node src/cli.mjs --strict-assets` from the tool checkout (absolute CLI path, application working directory), native `--project` and the locally packed launcher. Each disposable checkout was checked unchanged, with a newly tracked isolated src/unused-check-probe.ts, and after importing that file from the real entry. Expected unused sets were empty, only the probe, then empty. Expected exits were 0, 1, 0. Two additional controls track an isolated Markdown guide, icon, JSON and binary, then link the guide from the README and the other three files from the guide. The expected exits are 1 and 0. Compare reachable and unused sets and warning multisets. Individual edge descriptions may differ.

| Input | Extra single-entry candidates | JS warnings | Project warnings |
| --- | ---: | ---: | ---: |
| App 1 | 0 | 5 | 5 |
| App 2 | 0 | 24 | 24 |
| App 3 | 8 | 9 | 9 |
| App 4 | 4 | 4 | 4 |
| App 5 | 0 | 7 | 7 |
| App 6 | 9 | 21 | 21 |
| App 7 | 4 | 0 | 0 |

The 25 paths are 21 Vitest entries and four modules reached through tests, configuration or Worker imports. No application ignores were added. Comparing warning multisets by file, line and reason preserves all 70 JS occurrences. The two additional warnings in the earlier probe now resolve from literal rows. Both implementations reach the same 397 paths across baseline inputs. The 128 paths previously missing break down as follows.

| Reference source | Paths |
| --- | ---: |
| Conventional project entries, package manifests and repository metadata | 71 |
| Actions workflows and command targets | 19 |
| Markdown links | 19 |
| Vite glob | 10 |
| TypeScript project selections | 2 |
| Cloudflare config and static metadata | 4 |
| Literal rows and helper calls | 3 |

These checks establish agreement on the sampled inputs. The native output still provides less context than the JS trace. No end-to-end performance ratio is inferred from these different analysis scopes.

## Knip fixture scope

CI sets `UNUSED_CHECK_NATIVE_PARITY=1` after building the debug binary. Run `pnpm test:parity` with this environment to compare the native JSON with the JS and Knip expectations. All 18 categories have representative assertions. This is a fixture coverage measure. It does not establish feature completeness.

| Fixture | Categories | Native evidence and limits |
| --- | --- | --- |
| Core, Vite/Playwright, SVG | files, exports | Reachability and named/default ESM exports. Complex aliases and implicit plugin consumers remain incomplete. |
| Core and tooling | dependencies, devDependencies, binaries | Root and selected workspace manifests, imported packages, selected tool providers, TypeScript types and literal child process calls. Platform binaries vary. |
| Catalog and peers | catalog, catalogReferences, optionalPeerDependencies, unlisted, unresolved | Simple block catalogs, imported optional peers and missing local requests. Complex YAML remains incomplete. |
| Package imports | subpaths | Exact relative package import targets. Wildcards and conditional maps need more work. |
| Direct types and workspace imports | types, namespaceMembers, enumMembers | Oxc bindings, direct members and basic workspace entry resolution. Dynamic keys conservatively keep members. |
| Whole namespace call arguments | nsExports, nsTypes | Separates opaque namespace consumers from ordinary export findings. Escapes through other data structures remain conservative. |
| Default aliases and runtime components | duplicates, cycles | Named declaration plus default identifier. Multi-file static runtime components exclude type-only edges. |

Project mode reuses the parser module record and semantic bindings. It retains compact per-file facts, then propagates use through named and star re-exports. `modules.issues` contains nonempty groups. Export positions are zero-based UTF-8 byte offsets. `modules.cycles` lists sorted strongly connected components. `catalogs` is null for recognized unsupported catalog syntax. `staticImports.withoutStaticImport` is the raw import comparison. `staticImports.unusedDependencyCandidates` also accounts for `evidence` from scripts, type providers and package resolution. These additional diagnostics are informational and do not change exit codes. A missing static reference alone is insufficient evidence for removal.

On the seven fixed baseline inputs, name and path sets agreed with the JS reference for the 13 groups compared (exports, types, nsExports, nsTypes, enumMembers, namespaceMembers, duplicates, binaries, cycles, dependencies, devDependencies, unlisted and unresolved). Only four exports, one type and two unresolved references were positive. The other ten groups require the synthetic controls to exercise positive findings. The baseline reachability sets and dynamic warnings stayed unchanged.

A focused Linux release check used 1,000 tracked TypeScript files. A package main reaches a chain of 999 files through side-effect imports. Each file exports one constant and the last file is isolated. After one warm-up per binary, seven alternating fresh-process runs measured median elapsed time and maximum RSS with the same parent as above. Project mode went from 27.26 ms and 6.27 MiB to 34.49 ms and 9.11 MiB including 998 new export findings. These timings characterize additional work on this input only.

## Workspace controls in project mode

The nearest selected manifest owns import, tool and type evidence. Read the root report in `staticImports` and member reports in `workspaceImports` keyed by manifest path. Selection accepts a workspaces array and simple pnpm block or inline package lists. Exclusions win. The script reader follows literal commands, quoted paths and exec wrappers. In package scripts and workflow runs, a single leading literal assignment can resolve a Node or tsx target such as `DIR=src && node "$DIR/main.js"`. Unresolved variable targets in this form produce dynamic warnings. The probe never reads environment values. The first simple command substitution can supply a command reference, but its result is never inferred. Node preloads, local environment file arguments and a script entry are distinct from option values and arguments after the entry. Working directory changes, nested substitutions and full shell grammar remain outside this model.

For block-style Actions workflows the [working directory](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) for a script comes from the step, then job defaults, then workflow defaults, then the workspace root. A dynamic directory is insufficient evidence for a root script. The shared regression checks both analyzers against explicit expected paths without executing the scripts. npm workspace commands likewise use the package directory.

In Actions steps, a run alias can reuse a preceding scalar anchor in the same workflow. Edges include both line numbers. Alias copies are limited to 4 MiB per document. Unresolved run aliases warn and participate in `--strict-dynamic`. This reader does not expand YAML collections, merge keys or pnpm catalog anchors.

Oxc reads selected tracked manifests in their original key order. The conditional fixture checks import and require against Node self-resolution, with separate controls for a type import, wildcard, first matching default and explicit null block. This models import, require and types conditions. Pass repeatable `--condition=worker` or `--condition=development` flags after `--project` to opt into additional conditions. Key order in the package still controls precedence. The probe does not infer platform conditions, installed dependency trees or external redirects. Unused private subpath reporting covers exact local string targets only. The alias fixtures cover literal TypeScript paths with fallbacks and Vite object aliases using an imported path resolver. They do not cover inherited configs or arbitrary config functions.

A Linux release control used 40 members and a root, each declaring the same dependency and a main file. Only the odd-numbered members import it. The previous probe at 59d9ed4 reported the root dependency only and left 40 entry files unused. The new probe found all 21 unused declarations with no false positives and reached every entry. After one warm-up per binary, seven alternating fresh processes per build measured median elapsed time of 7.65 and 8.29 ms respectively, with maximum RSS of 5.83 and 6.07 MiB. The builds perform different amounts of work.

## Following indirect references

Local immutable identifier aliases carry static member reads across multiple assignments. The collector follows symbol identities and keeps mutable, exported, dynamically indexed and escaped enum aliases open. Object declarations and standalone destructuring assignments use the original property keys even for renamed bindings and defaults. Rest patterns, computed unknown keys and assignment results passed to a consumer remain conservative. This is not general data-flow analysis.

`possibleOutputs` pairs unresolved relative requests with reachable literal `writeFileSync` calls imported from Node fs. Each record includes the consumer, specifier, candidate output, writer and line. The comparison assumes the owning package directory as the working directory and accepts a missing script extension. With `--project --verify-outputs`, the probe checks filesystem metadata for those candidates only. A regular file is `present`, a missing path is `missing`, and links, directories and inaccessible paths are `unknown`. The probe never runs the writer. For a regular file with readable timestamps, `writerModifiedAfterOutput` flags whether the candidate writer has a later modification time. A later writer suggests possible staleness. Neither timestamp ordering establishes freshness, actual provenance or contents. A constant fs read outside the tracked set keeps an unresolved warning and records the normalized relative target in `untrackedReads`. The test runs its own synthetic writer between two checks while keeping the Git index fixed. These matches leave unresolved diagnostics and exit status intact.

On a second set of seven React snapshots, both project analyzers reached the same 412 files and returned the same 77 dynamic warnings. Two missing Worker imports had possible writers. The checks used network-isolated copies without executing builds. A matching diagnosis alone does not establish that a file can be deleted.

### Equal-scope React measurement

For each of those seven snapshots, pass the tracked TSX script in index.html to both `prototype/reference.mjs` and the release probe in explicit-entry mode. Compare their entire JSON graphs and exit codes before counting a run. Both reported 134 edges and 25 paths outside these single-entry graphs, with matching exits in every case. Those 25 paths may have other entries and are not project findings.

On Linux x64 the first sequential pass took 4168.3 ms for the TypeScript control and 61.1 ms for Rust. Five subsequent passes alternating order gave median totals of 4348.2 ms and 49.5 ms, with peak per-process RSS of 115.4 MiB and 4.5 MiB. Each invocation used a fresh process, including startup and Git. Filesystem caches were not cleared. This compares only static relative imports and re-exports under src, excluding project mode, plugins and full diagnostics.

<a id="confidence-based-ci-preview"></a>

## CI での判定と除外の見直し

信頼できるチェックアウトのルートで `unused-check-probe --project --ci` を実行する。既定の出力は JSON。ジョブの概要には `--format=markdown`、生成物の有無と更新時刻の確認には `--verify-outputs` を使う。製品版の JS コマンドと、試作の通常の `--project` の挙動は別。通常モード用の `--strict-dynamic` は CI モードと併用できない。

| 終了コード | 意味 |
| --- | --- |
| 0 | 未除外の検出がない。不要になった可能性のある除外は見直し一覧に残る |
| 1 | 未使用候補、静的な未解決 import、無効な除外などが残る |
| 2 | 構文エラー、読み取り失敗、引数の誤りなどにより解析を完了できない |

[確度の判定](src/project/ci.rs)は調査の順序を決めるために使う。`high` と `review` はどちらも未除外なら失敗する。削除の安全性を保証しない。

- `high` は非公開パッケージの明示的な main から静的に追える単純な構成などに限定する。未使用ファイルは到達経路も流入辺もないことが条件。
- [Vite の判定](src/project/ci/vite.rs)は単一の HTML 入口、標準のビルド、限定した React 設定、単純な JSX と静的 import などが対象。`src/assets` の一部の画像や、ファイル内からも参照されない単純な定数・型も判定する。独自プラグイン、複雑な設定、公開 API、暗黙のアイコン、動的参照や依存候補などは要確認とする。
- 生成元の候補は JSON の `possibleOutputs` に記録する。書き込み処理があっても、実行済みか、正しい生成物かは断定できない。対応する未解決 import は検出として残し、生成元の情報を重複計上しない。

[参照の根拠](src/project/proof.rs)を確認できた場合は、CI の JSON に `referenceEvidence` を追加する。例として、追跡済みの Vite の SVG、補間の前にホストとパスの開始位置が確定する HTTP(S) リンク、ページ内リンク、ブラウザの一時 URL、Node の `mkdtempSync` で新規作成したディレクトリ内の読み込みがある。URL の到達性や配信内容は検査しない。相対 URL の基準が動的な場合などは検出に残す。

`usedLocally: true` は同じモジュール内での参照があることを示す。見直すのは外部に公開する必要性で、定義を削除できるという意味ではない。`possibleOutputs` には取得できた範囲で import の行、書き込み元の入口、ルートの build スクリプトを `&&` で分けた実行順（`buildStep`、1 始まり）を含める。実行順は単純なコマンド列での記載位置で、実行や成功の確認には使えない。

動的参照や未追跡の読み込み先は、単独では CI 違反にしない。固定部分のある1か所の補間について、読み込み元、モジュール相対の import・URL、公開ディレクトリ内の JSX パスと整合する候補には、参照の可能性を `possibleReferences` として示す。該当する未使用候補は引き続き失敗対象で、使用済みとは断定しない。候補と結び付けられない動的参照は通常の `--project` の `unresolved` で調べられる。従来の `--strict-dynamic` は別の検査。静的な未解決 import、未対応のカタログやワークフロー設定は引き続き個別に報告する。

### 不要な export だけを修正する試作

まず `unused-check-probe --project --preview-exports=src/storage.ts` で名前・行・バイト位置・取り除く語を確認する。適用する場合だけ `unused-check-probe --project --fix-exports=src/storage.ts` を実行する。指定した1ファイルの `export` だけを取り除く。他のオプションとは併用できず、既定の解析や CI からは書き込まない。

[修正対象の判定](src/project/fix.rs)は、信頼できる Git ルートにある非公開の ESM アプリで、明示された main、src 直下の通常の JS・TS、拡張子付きの相対 import と単純な宣言に限定する。依存や設定のある一般のアプリ、未追跡の入力、リンク、入口、既定 export、再公開、宣言の結合、複数変数の同時宣言、未知の参照、最後のモジュール識別子を失う変更などは対象外。判定できなければ書き込まずに終了コード 2 を返す。適用時は対象と Git インデックスの一致を求める。

置換前に変更案を再解析し、対象の検出が消えること、宣言・内部参照数・残りの export が保たれることを確認する。変更中は別のプロセスで作業ツリーを編集しない。試作自体は型検査やビルドを実行しないため、適用後は差分と対象の検査結果を確認する。

### 理由を残して除外する

[除外規則](src/project/ci/ignores.rs)は解析後の検出にだけ適用する。追跡対象の `.unused-check-ignore` に1行ずつ書き、空白と `#` に続けて理由を必ず記す。

```text
src/manual/*.ts # 手動実行用の入口
types=Entry src/view.tsx # 外部ツールが参照する型
exports=handler src/api.ts # ホストが名前で呼び出す
dependencies=adapter package.json # 実行環境から読み込む
unresolved=../.worker/assets server/worker.ts # 配布時に別工程で生成
```

パス単独または `files パス` は未使用ファイルの検出だけを対象にする。パターンは `*`、`**`、`?` に対応する。ファイル内のコメント `// unused-check:ignore-file 手動起動用` も同じ範囲で効く。除外したファイルを新しい入口にせず、依存先や同じファイルの他の検出を残す。その他の分類には正確なパスと `分類:行番号` または `分類=検出の詳細` を使う。行が移動したときは理由と対象を再確認する。理由に秘密情報を書かない。

JSON 形式は `schemaVersion` 2。未除外の件数は `errors`、各検出は `findings` に分類、確度、パス、行番号（不明なら null）、根拠を記録する。`ignores` は記載元、行、対象、理由、適用件数を含む。先に適用した規則と重複する場合など、適用が0件の規則は `review: true` とする。Markdown は検出60件と除外40件までを表示する。

<a id="optional-github-reporting"></a>

### GitHub への任意の報告

[アダプター](actions.mjs)の `publishIgnores(raw, { context, github, core, sourceWorkflowId })` は、同じリポジトリ内の PR に対して専用のボットコメント1件を作成・更新する。除外の対象、理由、適用件数、見直し候補を最大40件示す。最後の除外がなくなれば既存コメントを更新する。内容が同じなら再投稿しない。fork、権限不足、古い SHA、不正なデータ、送信元 ID の未指定時などはジョブ概要または注釈に退避する。投稿用ワークフローや権限は追加していない。

[GitHub の安全対策](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)に従う。解析は読み取り専用とし、Secrets や永続化した認証情報を渡さない。書き込みは既定ブランチの独立した `workflow_run` ジョブで行う。レビュー済みの固定コードとコミット SHA で固定した Actions だけを使い、PR ごとに直列化する。投稿には `pull-requests: write`、成果物を取得する場合だけ `actions: read` を使う。書き込み側で PR コードを取得・実行しない。`pull_request_target` で PR コードを実行しない。

呼び出し側で対象の実行 ID と成果物の対応を確認し、展開前にパス、リンク、サイズを検査する。JSON は固定ファイルか API で渡し、シェルや式に埋め込まない。アダプターは成果物の取得、認証、権限設定を行わない。

## Security checks

The crate forbids unsafe code in its own sources. CI runs locked builds, Clippy with warnings denied and integration tests. These do not audit dependencies. GitHub [supports Rust with CodeQL build mode none](https://docs.github.com/en/code-security/how-tos/find-and-fix-code-vulnerabilities/manage-your-configuration/codeql-for-compiled-languages). Check for an actual Rust analysis job before counting that coverage. Preserve the Actions and JavaScript/TypeScript analyses.

## Local npm rehearsal and next steps

`stage.mjs` takes a native binary for the current host, an existing empty staging directory and a reviewed third-party notices file. It creates private CLI and platform package directories with exact matching optional dependency versions. Run `npm pack --ignore-scripts` in each directory, then `npm install --offline --ignore-scripts --no-audit --no-fund` with both local tarball paths in a clean consumer. The CLI resolves the platform package without a shell or install hook. Git and Node are required on the consumer host. Missing optional dependencies produce an error. There is no download or compile fallback.

CI checks the eight optional dependency entries and runs the npm-installed command on the host. It packs both private packages and installs their local tarballs offline with scripts disabled on Windows, Linux glibc and macOS for both x64 and arm64. The test checks the Node architecture and Rust host against the runner architecture. Linux x64 glibc was also packed and installed locally with reviewed notices. Linux musl on x64 and arm64 still requires native validation. The Linux launcher assumes musl when glibc is absent. Verify actual binaries, supported libc baselines, executable permissions and package-manager platform selection on every target before distribution. No registry publication or cross-target release automation is included.

The locked Cargo metadata for 136 third-party packages includes MIT, Apache-2.0, Unicode-3.0 and Zlib terms. One dual-licensed crate allows Apache-2.0 or GPL-2.0-only. Use the Apache option for redistribution. The local native tarball included upstream license texts and notices, using upstream MIT licenses at the corresponding Oxc, resolver and built-in modules revisions for crates missing a license file. Review target-specific notices, attribution and redistribution obligations before any release.

Keep the full JS CLI and its 18-category comparison fixtures during migration. Next extend shell and YAML coverage and test nested member access. Keep GitHub Actions and Cloudflare independently switchable. Recheck multi-entry app parity, dynamic warnings, memory and end-to-end time before deciding on a production implementation.
