#!/usr/bin/env bash
set -euo pipefail
# 各 Linux ランナーと同じ CPU の Alpine に、試験用ファイルだけを渡す。
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) exit 2 ;;
esac
docker build --network none -t unused-check-test-musl - <<'DOCKER'
FROM alpine/git@sha256:6b1d697616ee661cada7b2eb3e46202087ccb6aa14cdee2b316b3cf0f2930d06 AS git
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
COPY --from=git /usr/bin/git /usr/bin/git
COPY --from=git /usr/lib/libpcre2-8.so.* /usr/lib/
RUN git --version && node -v && npm -v
DOCKER
dir=$(mktemp -d)
cp "$1" "$dir/probe"
tar -cf - LICENSE prototype/{stage.mjs,launcher.cjs,Cargo.toml} -C "$dir" probe |
docker run --rm -i --network none --user node --cap-drop ALL --security-opt no-new-privileges \
  -e HOME=/tmp -e ARCH="$arch" unused-check-test-musl sh -eu -c '
  mkdir /tmp/test && cd /tmp/test
  tar -xf -
  test "$(node -p process.arch)" = "$ARCH"
  mkdir stage consumer project
  node prototype/stage.mjs probe stage prototype/Cargo.toml
  cd consumer
  echo "{\"private\":true}" > package.json
  npm pack --offline --ignore-scripts ../stage/cli ../stage/native
  npm install --offline --ignore-scripts --no-audit --no-fund ./*.tgz
  test -x "node_modules/@unused-check-probe/linux-$ARCH-musl/probe"
  # インストール後もライセンスと試験用の告知が完全に残ることを確認する。
  platform=node_modules/@unused-check-probe/linux-$ARCH-musl
  cmp "$platform/THIRD_PARTY_NOTICES" ../prototype/Cargo.toml
  cmp "$platform/LICENSE" ../LICENSE
  cmp node_modules/@unused-check-probe/cli/LICENSE ../LICENSE
  cd ../project
  git init -q
  echo "<html></html>" > index.html
  echo "console.log(1)" > check.js
  git add .
  cli=../consumer/node_modules/.bin/unused-check-probe
  status=0
  "$cli" --project --ci > result.json || status=$?
  cat result.json
  test "$status" = 1
  node -e "const r=require(\"./result.json\");if(r.errors!==1||r.findings[0].file!==\"check.js\")process.exit(1)"
  echo "<script type=\"module\" src=\"./check.js\"></script>" > index.html
  "$cli" --project --ci
'
