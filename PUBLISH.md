# npm への公開

初回版は公開済み。以後は [npm 配布](.github/workflows/publish.yml) を GitHub Actions から手動実行する。通常の CI、PR、タグでは公開しない。実行前に対象の版と SHA について本人の承認を得る。

## 1. 版と成果物を確定する

1. [配布定義](prototype/distribution.mjs) の `version` を新しい安定版（数字3組）に変更する PR をレビューしてマージする。ルートの非公開 JS パッケージは公開しない。
2. 保護された main の [CI](.github/workflows/ci.yml) と3言語の CodeQL がすべて成功するまで待つ。CI は7環境でのビルド・実行、全8件の内容と npm の選択、pnpm の終了コードを検証する。対象ごとの告知と対応 OS は [判定表](prototype/README.md#npm-リリース候補の判定表) を確認する。
3. main の先頭 SHA、CI の URL 末尾の実行 ID、同じ実行の `npm-candidate-<SHA>` の ZIP ダイジェストを記録する。個々の tgz のハッシュと区別する。例えば `gh api repos/ttokutake/unused-check/actions/runs/RUN_ID/artifacts --jq '.artifacts[] | [.name,.digest,.expired]'` で確認できる。
4. Actions → **npm 配布** → **Run workflow** で main を選ぶ。`run_id`、`version`、`digest`（`sha256:` を除く小文字64桁）と `submitted` を入力し、**publish はオフ**で実行する。読み取り専用の計画を照合する。npm ログインや環境設定は不要。手元では ZIP を空のディレクトリに展開し、同じコミットのルートから Linux で `node scripts/publish.mjs --plan /path/to/archives` を実行できる。手元では GitHub 側の照合を行わない。

`submitted` は下記の一覧の先頭から、同じ版で一度でも送信を試みた件数。新しい版の初回は `0`。中断時は過去の公開ログの「送信開始」の最大番号を使い、結果不明の送信も数える。件数が分からなければ停止する。送信済みの範囲で1件でも同じ版・内容を取得できなければ再送しない。

公開済みの版を異なるビルドで再作成すると不一致で停止する。特に Windows のバイナリは再ビルドで変わり得る。

## 2. 公開前の設定確認

設定済みなら再登録しない。初回や失効時は実公開の直前に、次の内容で設定する。

- GitHub の Settings → Environments に `npm` を作成し、Required reviewers に本人を指定。Deployment branches and tags は Selected branches and tags を選び、branch の `main` だけを登録する。タグは許可しない。本人が手動起動して自分で承認する場合は自己承認を禁止しない。管理者の保護バイパスは無効を推奨。シークレットは不要。
- npm の対象パッケージごとに Settings → Trusted Publisher → GitHub Actions を選ぶ。所有者は `ttokutake`、repository は `unused-check`、workflow filename は `publish.yml`（ディレクトリなし）、environment は `npm`。このリポジトリでは直接公開用に **npm publish** を許可する。npm の設定画面で常に許可される **npm stage publish** は使わず、**npm dist-tag** は許可しない。アカウントの2FAを有効にし、公開権限を確認する。CLI で新規設定する場合は各パッケージに対して次の形式を使う。

```sh
npm trust github PACKAGE --repo ttokutake/unused-check --file publish.yml --env npm --allow-publish --allow-stage-publish
```

```text
@ttokutake/unused-check-linux-x64-gnu
@ttokutake/unused-check-linux-x64-musl
@ttokutake/unused-check-linux-arm64-gnu
@ttokutake/unused-check-linux-arm64-musl
@ttokutake/unused-check-darwin-arm64
@ttokutake/unused-check-win32-x64
@ttokutake/unused-check-win32-arm64
@ttokutake/unused-check
```

**新規設定ごとに2日以内の初回公開成功が必要**。計画の確認や同一版のスキップでは有効化されない。失効した設定は削除して再作成する。正常に有効化した設定は次回から再利用する。

## 3. 手動公開と中断後の再開

- 同じ入力で **publish をオン**にして起動する。plan のログと本人が承認した SHA・版・ダイジェストを照合してから、Review deployments で本人が GitHub Environment `npm` を1回承認する。承認はその実行の8件に共通で、npm 側での段階公開や個別承認は行わない。再開時は新しい実行で改めて承認する。GitHub ホストの公開ジョブだけが OIDC を使用する。長期トークン、認証用 npmrc、タグは不要。
- 承認後も同じ main・CI・ZIP と SHA256SUMS を再確認する。全パッケージの版・公開名・リポジトリ・同梱物を照合し、ネイティブ7件を順に公開する。レジストリの版・SHA-512 と実際の tgz がすべて一致してから CLI を最後に公開する。公開時は provenance を要求し、公開後に npm の各パッケージでリポジトリと実行元を確認する。
- 送信は各1回。各送信後、対象版が一覧にない場合と、対象版が一致して tgz だけが 404 の場合は、5秒から最大30秒間隔で計10分まで読み取りを繰り返す。権限エラー・通信失敗・内容の不一致では即停止する。
- 中断時は GitHub の Re-run を使わない。レジストリに反映されてから、同じ main・版・CI 実行 ID・ダイジェストと更新した `submitted` で計画を新規に確認する。既存分の SHA-512 と tgz が一致し、未送信分だけが公開予定になったことを照合し、再開の承認を受ける。同じ版で内容が違う場合、main が進んだ場合、成果物が失効した場合は停止して新しい版を検討する。途中で main を更新しない。再梱包、強制公開、別の版への自動切替は行わない。
- 公開後は隔離環境で実インストールを確認する。既存アプリは全件の公開から72時間以上経過後に導入を別途判断し、経過時間の例外は追加しない。

## 0.1.1 の中断分を再開する場合

[初回の公開](https://github.com/ttokutake/unused-check/actions/runs/53277097666) で Linux x64 glibc 版のみ送信済み。次の計画では `version=0.1.1`、`submitted=1`、`run_id=53275290092`、`digest=362ad52089946b9f848c0cd2fa2dfb141fa8cb4100c39bbe53ebebd0da00495f` を指定する。新しい main の CI が作る ZIP には差し替えない。

- 取得元は元の main `c1a3b7024b6629992ff07d23c467182d4be94673` の [成果物 18457401880](https://github.com/ttokutake/unused-check/actions/runs/53275290092/artifacts/18457401880) だけ。元の CI・CodeQL・ZIP・全 tgz の検証を維持する。
- 公開処理は修正後の保護された main で実行する。元の SHA の子孫で、差分が公開手順・テスト・文書だけに限られ、verify と3言語の CodeQL が成功した場合のみ許可する。残りの provenance の実行元 SHA は修正後の main になる。配布物の出所は元の CI とダイジェストで照合する。
- 先頭が「一致」、残り7件が「公開予定」であることを確認する。さらに中断した場合は送信件数を増やす。他の版では通常どおり実行元 main と成果物の SHA が一致することを要求する。

公式資料：[npm Trusted Publishers](https://docs.npmjs.com/trusted-publishers/)、[npm trust](https://docs.npmjs.com/cli/v12/commands/npm-trust/)、[GitHub 環境保護](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)、[手動起動](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)
