# unused-check

## npm 版の導入

公開パッケージ `@ttokutake/unused-check` のコマンドは `unused-check` です。Node.js のランチャーが OS に合う Rust 版を起動します。リポジトリ直下の JS パッケージは非公開の比較用です。

Git で追跡する JS・TS・CSS と Web 資材の未使用候補を静的に調べます。
Git と Node.js が必要です。macOS は Apple Silicon と ARM64 版 Node.js が必要です。Intel Mac は非対応です。任意依存を有効にしてください。導入時にコンパイルやスクリプト実行は不要です。

```sh
pnpm add -D -E @ttokutake/unused-check
pnpm exec unused-check --files
pnpm exec unused-check --project --ci --format=markdown
```

最初はファイル検査だけを推奨します。通常検査は読み取り専用です。終了コードは成功 0、指摘あり 1、実行不能 2 です。
詳細は [導入条件・理由付き除外と検査範囲](https://github.com/ttokutake/unused-check/blob/main/prototype/README.md) を参照してください。

[配布対象・互換性・成果物の確認](prototype/README.md#npm-リリース候補の判定表)

[メンテナー向け公開手順](PUBLISH.md)

### 変更案を確認する場合

普段の作業ツリーと CI では読み取り専用の検査を使います。`--project --preview` の `skipped` や `unsupported` は修正の安全条件を満たせないという意味です。指摘の有無は `--project --ci` で確認してください。

- [対応する非公開アプリ](prototype/README.md#explicit-autofix)に限り、変更のない独立した clone のルートから、外部に用意した検証済みの CLI でプレビューします。通常の作業ツリーを掃除する必要はありません。
- `.git` がファイルの linked worktree は対象外です。未追跡入力の検査では Git が無視する `node_modules` やビルド出力も停止理由になります。
- 差分の予定を確認してから、同じ環境で明示的に `--project --autofix` を実行します。適用後は差分を確認し、再検査・テスト・ビルドを通して PR でレビューします。CI からの書き込みは拒否します。

## 開発と比較試験

[開発の優先順位と安全条件](ROADMAP.md) に、Biome との分担やテスト専用の参照、CSS 内の定義の扱いをまとめています。

Rust 版は [未使用のローカル宣言と import](prototype/README.md#local-bindings) も通常検査と CI で報告します。`--project --locals` で保留した名前と根拠を調べられます。宣言と import は自動削除しません。

Rust 版は `--project` と `--project --ci` で CSS のクラス・ID・カスタムプロパティ・キーフレームを検査します。非公開アプリでは、HTML・JSX に残る固定クラス名も CSS や DOM 操作、E2E の利用箇所と照合します。未除外の具体的な候補があれば終了コード 1 です。判定保留だけなら成功し、定義の自動削除は行いません。`--project --css` で [全定義と参照元](prototype/README.md#css-definitions)を確認できます。JS 版にはこの判定を追加していません。

Rust 版の [CI 判定と理由付き除外](prototype/README.md#confidence-based-ci-preview)では、未除外の未使用候補や静的な未解決 import があれば失敗します。動的参照だけでは失敗しません。JS 版の終了条件は従来どおりです。

`knip --files` からの移行を試す場合、公開 CLI の `unused-check --files` で未使用ファイルと無効な除外に判定を限定できます。画像や CSS などの追跡資材も対象です。

pnpm と Vite を使うリポジトリを読み取り専用で静的解析し、未使用候補と判定の根拠を示します。Knip を独立した実装で置き換えるのが目標です。Knip は開発時の比較だけに使い、解析器からは呼び出しません。

<a id="design-and-rollout"></a>
## 設計と導入方針

- まず pnpm、TypeScript／JavaScript、Vite を対象にします。GitHub Actions と Cloudflare の固有処理はそれぞれ無効化できるアダプターに分けます。
- HTML、スクリプト、テスト、起動条件のあるワークフロー、そこから呼ばれる再利用ワークフロー、Worker の入口などから追跡します。ビルド出力は元のソースに対応付けます。
- import、CSS の import と URL、SVG 内の画像や別の SVG への参照、画像、フォント、アイコン、マニフェスト、静的アセットのパスをたどります。公開ディレクトリへのコピーだけでは使用済みと判定しません。
- 動的参照や独自の生成処理が不明でも未参照ファイルを報告します。静的に判定できた候補と確度の低い候補を区別し、未解決の参照も別に示します。通常実行と CI は読み取り専用です。Rust 版だけは、[変更案を確認](prototype/README.md#explicit-autofix)した後、明示的な `--autofix` で限定した未使用ファイルの削除と不要な export の解除ができます。Unix と Windows では、孤立した定数や型だけのファイルに加え、最小 Vite 構成の `src/assets` 直下にある一部の PNG・WebP・SVG・CSS を削除できます。公開ディレクトリや設定は削除しません。非公開の Vite アプリでは、内部利用される型と、一部の React 構成で開発サーバーが使う補助関数の export 解除に対応します。GitHub Actions が通常実行とテストの両方で読み込む非公開 Node.js モジュールも、条件を満たす補助関数の export を外せます。Worker とテストが同じクラスを生成し、そのメソッド内だけで呼ばれる補助関数にも限定的に対応します。いずれも関数本体とファイルは残します。
- JS 版と Rust のプロジェクト解析は Git の追跡ファイルを対象にします。未解決の相対 import のうち、正規化した追跡外のパスが `git check-ignore` に一致するものは、未生成でも実在していても未解決エラーから外します。JS は `modules.gitIgnoredImports`、Rust は `gitIgnoredImports` に記録します。追跡後に `.gitignore` を追加しても、そのファイルの検査は続きます。
- JS 版の明示的な除外には、Git で追跡する `.unused-check-ignore` のリポジトリ相対パスや glob、ソースの先頭コメント `// unused-check:ignore-file <reason>`（CSS、HTML、シェルでも該当のコメント記法を使用）、手動の入口指定 `unused-check:keep <reason>` が使えます。従来の理由なしパスとコメントは入口として依存先をたどります。`tools/check.mjs # 外部から起動` や `files tools/*.mjs # 外部から起動` は、対象の未使用ファイルだけを除外し、依存先を入口にしません。該当なし、不正、重複のパターンは報告します。旧コメント `unused-check:ignore` も除外に使えますが、移行を促す診断を出します。動的参照の除外は該当ファイル内に限ります。
- ローカルと CI で、対象のビルドやスクリプトの実行、外部サービスへの接続、秘密情報の取得をせずに動作させます。CLI の整備に合わせて安定した JSON 診断と読みやすい要約を提供します。

<a id="parity-target-not-all-implemented"></a>
## Knip 置き換えの目標と現在地

| 分野 | 現在の試作 | 置き換えまでの課題 |
| --- | --- | --- |
| 未使用ファイルとアセット | 一般的なスクリプト、HTML、CSS、マニフェスト、画像・フォントへの到達判定 | 入れ子の Vite ルート、計算で決まる別名、動的パターンの拡充。追跡中の通常ファイルすべてを候補にする |
| import と依存 | 実際の import、未使用・未宣言候補、既知のツールの実行コマンド、環境型、カタログとワークスペースの宣言 | ワークスペース全体の解決とルート検出、任意のプラグインの実行コマンド、本番用と開発用の区別、パッケージの exports とサブパス |
| export とメンバー | 未使用の export・型候補、名前付き・既定の再公開、別名の重複、enum と名前空間のメンバーの意味解析 | 参照の意味解析の拡充、実行時の利用元、パッケージの公開 API |
| 循環 | 実行時 import の強連結成分（SCC）の試作 | 型専用と実行時の正確な解決 |
| フレームワークとツールの入口 | スクリプト・テスト、Vite、GitHub Actions、Wrangler の初期対応 | 対応ツールの網羅的なテスト例、設定解析、プラグイン |
| ワークスペースと本番モード | pnpm カタログ・ワークスペース検査、ローカルパッケージのサブパス、パッケージ別の依存、TS のパス別名 | モノレポ全体のグラフと解決、実行用と開発用の区別 |
| CLI と CI | JSON レポート、アセットと動的参照の厳格モードを任意指定 | 安定した診断コード、対応方法の分かる説明、終了コード、再現可能な結果。通常実行と CI では削除しない |

既存の検査を置き換える前に、代表的な pnpm・Vite プロジェクトと合成テストを読み取り専用で比較し、差を確認します。

<a id="prototype-run"></a>
## JS 比較版の実行

`pnpm install --frozen-lockfile` の後に `pnpm test` を実行します。内容を確認済みの Git 作業ディレクトリで、このプロジェクトの `src/cli.mjs` を Node で実行すると、そのディレクトリの Git 追跡パスを読み取ります。試作の出力はまだ本番の合否基準には使いません。`unusedSuspects` は未解決の参照があっても現時点の未参照候補をすべて含みます。確度は `candidates` と `uncertain` で確認します。`--strict-assets` では未使用候補と不正な除外パターンで失敗し、`--strict-dynamic` では未除外の未解決参照でも失敗します。

開発用依存の Knip との比較は `pnpm test:parity` で別途実行します。必要なツールと固定版は package.json とロックファイルを参照してください。

<a id="reading-file-evidence"></a>
## ファイルの判定根拠を読む

- `assets.used[path]` で到達可能なファイルから入口へさかのぼれます。ルートの Vite 設定では静的な既定 export と単純な `defineConfig` コールバックを実行せずに読みます。文字列の別名は import、CSS の URL、対象を含める glob に適用します。`false` を含む `publicDir` の指定は既定値を上書きし、解析器の明示設定が最優先です。
- アイコンは HTML のリンク、CSS の URL、Vite の import、Worker のファイル読み込みから追跡できます。ウェブマニフェストと HTML からリンクされた JSON マニフェストではショートカットのアイコンも対象です。`favicon.ico` という名前だけでは根拠になりません。削除前にブラウザの暗黙の要求と外部利用を確認してください。
- `assets.possibleBrowserFallbacks` にブラウザの暗黙の探索規約に該当する2種類の根拠を記録し、`assets.used` に含めます。到達可能な HTML に対応するアイコンのリンクがなく、検出した [Vite の公開ディレクトリ](https://vite.dev/guide/assets#the-public-directory)直下に該当ファイルがあることが条件です。[HTML のファビコン探索](https://html.spec.whatwg.org/multipage/links.html#rel-icon)の `/favicon.ico` と [Apple のホーム画面用アイコン探索](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/ConfiguringWebApplications/ConfiguringWebApplications.html)の `/apple-touch-icon.png` が対象です。サイズ違い、ルート以外への配置、サーバーでの書き換えは手動確認が必要です。ビルドに含まれるだけでは実際の通信の有無や転送量は分かりません。
- ルートの単純な `vite build` スクリプトでは `assets.unresolved[].possibleBuild` が出力ディレクトリと整合する読み込みを示します。ループ内のリテラル、テンプレートの接頭辞、Node のディレクトリエントリーの親と名前が根拠になります。接頭辞が一致しても実行時に別の階層へ移動する可能性があります。ビルドは実行せず、出力の存在も仮定しません。動的参照の厳格モードでは失敗対象です。
- 公開ディレクトリへの再帰的な `cpSync` から絶対 URL と追跡中のコピー元を対応付け、設定の行を示せます。ビルドモードによって通り得る経路なので、コピー先の各ファイルには利用元の確認が必要です。
- `assets.resolvedReads` は作業ディレクトリをリポジトリのルートと仮定し、リテラル、ローカル定数、単純な Node のパス式から特定した追跡対象を記録します。`assets.optionalReads` は対応する `existsSync` 条件の内側にある未追跡の読み込み先を記録します。ディスク上の実在は確認しません。
- 条件付きの補間が1つなら `possibleBuild.targets` にリテラルの出力パスを加えられます。ローカルのアロー関数では `possibleArguments` が直接の呼び出し元の相対ファイル名リテラルを記録します。作業ディレクトリが変わり得るため、読み込みは未解決のままです。
- Node の動的な読み込みではローカル定数やそのテンプレートに対応する肯定条件の行を `existsSyncLine` に記録できます。`runtimeOrigin` は一時ディレクトリ、ランナーのパス、Playwright のダウンロード、テスト出力の可能性を示します。ローカル関数末尾の省略記法による戻り値もディレクトリの手掛かりになりますが、後から変更され得ます。
- `possibleWriters` は、変数1つのテンプレートでディレクトリのリテラルが同じで、ファイル名の先頭・末尾が整合する到達可能な Node の書き込み・追記を列挙します。変数の値や実行順は一致するとは限りません。読み込みは未解決のままで、一致したファイルも使用済みにはしません。環境変数の値や生成物の内容は確認しません。
- 引数1つの `new URL(value)` には絶対 URL が必要です。動的な呼び出しは `assets.runtimeUrls` に入口からの経路とともに示し、`--strict-dynamic` の相対パス検査から分けます。スキームや実在は未確定です。モジュール相対 URL と import は単純なローカル文字列定数を追跡します。`.href` 経由のモジュール相対 URL の動的 import では、`possibleGenerators` がパスのリテラルと一致する到達可能な Node の `writeFileSync` 呼び出しを示します。実行順は不明で、import は未解決のままです。
- ワークスペースの exports は null による除外も含め、ワイルドカードより完全一致のサブパスを優先します。公開入口の内部 import にあるすべての export や enum メンバーまで公開扱いにはしません。
- `assets.unresolved` は入口からの経路、動的呼び出しでは行と引数式も含みます。実行時の入力、生成名、関数をまたぐパスは不明な場合があります。候補に対処する前に `possibleDynamicReferences` を確認してください。正規表現の別名、任意の設定関数、生成済みビルドツリーは解析対象外です。

<a id="bounded-references-and-comparison"></a>
## 範囲を限定した参照解析と比較

- 文字列の値を持つレコードをその場で最大128件並べた配列に `.map` を適用する場合、フィールド、ローカル定数、文字列の厳密比較、条件付きの接尾辞、テンプレートを組み合わせて解析できます。直接のファイル読み込みとローカル関数の呼び出し1段を追います。`assets.resolvedReads` の `mapLine`、`viaLine`、読み込み位置を確認してください。他にも呼び出し元があり得るため、関数の動的な引数も表示します。入力が不明でも一致し得るファイルを一律に使用済みにはしません。
- 最大128件の文字列かタプルをその場で列挙した `for...of` では単純な const 束縛を通じてパスを得られます。`loopLine` はループの位置です。各行の値の組み合わせを保ち、一部だけ解決できた読み込みにも警告を出します。
- Cloudflare 解析を有効にすると、`assets.runtimeBindings` が Miniflare の Durable Object と、同じ Worker の単一のバンドル済みモジュールを提供する Vite SSR の入口を結びます。その入口で明示的に公開した同名クラスだけを使用済みとします。無関係かもしれない文字列は利用元の候補にとどめます。外部 Worker のバインディング、任意のビルド工程、計算で決まるモジュール一覧は手動で確認します。
- `pnpm test:parity` は隔離したテスト例でワークスペースの enum メンバー、Vite の HTML、Playwright のテスト入口などを Knip と比較します。実プロジェクトでは使い捨てコピーで凍結インストール後に `pnpm compare:knip /path/to/trusted-copy` を使います。Knip プラグインはプロジェクトの設定を実行し、生成ファイルを書き込む場合があります。認証情報を持ち込まず、設定を事前確認し、プラグインの読み込みが失敗した比較は未完了と扱います。単体解析器は Knip を呼び出しません。

<a id="reviewing-export-and-dependency-findings"></a>
## export と依存の検出を確認する

- export が未使用でもモジュール内で関数を呼んでいる場合があります。直接公開した関数の `localCallLines` は、同一ファイルでその関数本体の外から直接呼び出す行を示します。実装を残す必要性と公開の必要性は個別に判断します。行の情報がなくても呼び出し元がないとは限りません。
- `usedDependencies[].refs` は import、パッケージ解決、スクリプトの実行コマンド、リテラルによる子プロセスの呼び出しを区別します。モジュール指定子がビルド時だけ使うパッケージのサブパスを指す場合もあります。
- `externalBinaries` は既知のプラットフォームコマンドとランナーの一時ディレクトリ内で実行するツールを記録します。インストールの有無は確認しません。`pnpm exec` など明示的なパッケージ呼び出しは依存宣言と照合します。
- npm script や GitHub Actions のステップの先頭にある `cd app && node check.mjs` のような相対移動を追跡します。移動先が変数や分岐に依存する場合、ルートの同名スクリプトを使用済みと決めつけません。Actions で作業場所が不明でもスクリプトの相対パスが分かる場合、一致し得る候補の `assets.possibleDynamicReferences` に参照元と `run` の行番号を示します。
- シェルの一般的な引用、コメント、パイプ、コマンド置換、制御構文を実行せずに解析します。算術展開ではオペランドを読み飛ばし、入れ子のコマンド置換を残します。単純なヒアドキュメントの本文はデータとして扱います。その中の展開、計算で決まるコマンド、複雑なラッパー、シェル固有の構文には手動確認が必要な場合があります。Knip との差を判断する前に設定した入口とプロジェクトパスを比較します。

<a id="knip-issue-coverage"></a>
## Knip の診断分類別の対応状況

[公式の診断分類](https://knip.dev/reference/issue-types)を依存グループも分けて検出ごとに比較します。「確認済み」は該当の[比較テスト](test/parity.test.mjs)で両ツールが同じ検出を返すことを確認した範囲です。[単体テスト](test/graph.test.mjs)では同名変数による隠蔽、動的なキー、オーバーロード、型専用 import も試します。名前空間と循環は Knip の該当分類を明示指定します。完全な互換性を保証するものではありません。凍結インストール後に `pnpm test` と `pnpm test:parity` を実行してください。テスト名は検索用の先頭部分です。

| 分類 | 状態 | テスト名 | CLI の根拠と制約 |
| --- | --- | --- | --- |
| files | 確認済み | independent checker agrees | `assets.unusedSuspects` は Knip のプロジェクト範囲外の非コード資産も含む |
| subpaths | 確認済み | exact package imports | `assets.unusedSubpaths` は完全一致と `*` 1個のキーで[条件付きのローカル参照](prototype/README.md#package-imports)に対応。配列、外部転送は判定対象外 |
| dependencies | 確認済み | independent checker agrees | `dependencies.unusedDependencyCandidates` をグループごとに表示 |
| devDependencies | 確認済み | Knip comparison includes local-only | 同じ項目で既定モードのみ確認 |
| optionalPeerDependencies | 確認済み | pnpm catalogs | `dependencies.referencedOptionalPeers` は import された任意の peer 依存を報告。未参照でも可 |
| unlisted | 確認済み | pnpm catalogs | `dependencies.unlistedDependencies` で直接のパッケージ import を確認 |
| binaries | 確認済み | Knip comparison includes local-only | `dependencies.unlistedBinaryCandidates` はリテラルのコマンドに対応。プラットフォームのツールの扱いには差がある |
| catalog | 確認済み | pnpm catalogs | `dependencies.unusedCatalogEntries` で pnpm の既定・名前付きカタログ宣言とワークスペースのパッケージの依存グループを照合 |
| catalogReferences | 確認済み | pnpm catalogs | `dependencies.catalogIssues` に名前空間付きの欠落項目を記録。overrides などマニフェスト以外の参照は要確認 |
| unresolved | 確認済み | pnpm catalogs | `modules.unresolvedImportCandidates` で相対モジュールの欠落を確認 |
| exports | 確認済み | SVG components | `exports.unusedExports` は到達可能なモジュールを対象とする |
| types | 確認済み | named types | `exports.unusedTypes` で名前付きインターフェースを確認 |
| nsExports | 確認済み | namespace arguments | `exports.nsExports` は名前空間全体を引数にし、静的なメンバー参照がない場合に対応。計算されたキーでは全メンバーを残す |
| nsTypes | 確認済み | namespace arguments | `exports.nsTypes` は同じ引数の型候補を分離して呼び出し位置を記録。間接的に名前空間が外に渡る場合は保守的に判断 |
| enumMembers | 確認済み | Knip comparison covers enum | `members.enumMembers` でワークスペースからの import を確認 |
| namespaceMembers | 確認済み | named types | `members.namespaceMembers` で公開された TypeScript 名前空間を確認 |
| duplicates | 確認済み | duplicate default symbols | `exports.duplicateAliases` は直接の名前付き宣言と既定の代入を組にする。他のローカル別名は `sameSymbolAliases` に残す。モジュール間の別名は未検証 |
| cycles | 確認済み | duplicate default symbols | `modules.runtimeCycles` で2ファイルの実行時循環を検出し、インラインの型専用 import を除外。強連結成分に複数の循環経路が含まれる場合があり、重大度や経路の列挙には差がある |

GitHub Actions 解析が有効な場合、`RUNNER_TEMP` フィールド配下に結合したパスをローカル関数に直接渡すと、動的読み込みに `possibleCallers` を付けられます。フィールドが関数の引数に属する場合もあります。`process.env.GITHUB_EVENT_PATH` の直接参照または分割代入は `runtimeOrigin` の根拠になります。環境変数を実際に読んだり警告を抑制したりはしません。

[独立した Rust 版](prototype/README.md)では静的モジュールグラフの比較と、任意指定のプロジェクト検出を検証しています。

## このリポジトリの CI

[CI](.github/workflows/ci.yml) の必須検査 `verify` は次の検査の成功を要求します。CodeQL は別途実行します。

- Linux の `quality` で `pnpm --silent check --strict-assets` による読み取り専用の自己検査と `cargo fmt --check`、[cargo-shear](https://github.com/Boshen/cargo-shear) の `--locked --deny-warnings` を実行します。自己検査の対象は JS 版の未使用ファイル候補と除外の不備です。動的参照だけでは失敗しません。PR では GitHub Dependency Review で開発依存を含む変更を確認し、深刻度が high 以上の脆弱性を新しく持ち込む場合に失敗します。
- Linux x64 のテストでビルド済みの Rust 版を使い、`prototype/target/release/unused-check-probe --project --ci --format=markdown` を1回実行します。JS 版のファイル検査に加えて依存・宣言・CSS 定義などを確認し、理由付きの除外と見直し対象もログに残します。自動修正は行いません。
- 5 ランナーの `test` で JS と Rust の CLI、Knip との比較、リリースビルド、全ターゲットの Clippy、ローカル導入を検証します。Linux では musl も含めて全体で7環境を検証します。`archives` で CLI とネイティブ版の計8件をまとめて導入確認します。Cargo の `unused_dependencies` はビルド構成ごとに判定し、cargo-shear は開発依存と未接続の Rust ファイルも静的に調べます。依存解決は行いますが、cargo-shear のマクロ展開や修正は使いません。
