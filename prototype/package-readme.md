# @ttokutake/unused-check

Git で追跡する JS・TS・CSS と Web 資材の未使用候補を静的に調べます。
Git と Node.js が必要です。macOS は Apple Silicon と ARM64 版 Node.js が必要です。Intel Mac は非対応です。任意依存を有効にしてください。導入時にコンパイルやスクリプト実行は不要です。

```sh
pnpm add -D -E @ttokutake/unused-check@0.1.0
pnpm exec unused-check --files
pnpm exec unused-check --project --ci --format=markdown
```

最初はファイル検査だけを推奨します。通常検査は読み取り専用です。終了コードは成功 0、指摘あり 1、実行不能 2 です。
詳細は [導入条件・理由付き除外と検査範囲](https://github.com/ttokutake/unused-check/blob/main/prototype/README.md) を参照してください。
