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
mkdir -p "${ARCHIVE_OUT:-$dir}"
node prototype/notices.mjs "$dir/notices" "$(uname -m)-unknown-linux-musl"
tar -cf - LICENSE prototype/{stage.mjs,distribution.mjs,install-fixture.mjs,launcher.cjs,package-readme.md} -C "$dir" probe notices |
docker run --rm -i --network none --user node --cap-drop ALL --security-opt no-new-privileges \
  -e HOME=/tmp -e ARCH="$arch" unused-check-test-musl sh -eu -c '
  exec 3>&1 1>&2
  mkdir /tmp/test && cd /tmp/test
  tar -xf -
  test "$(node -p process.arch)" = "$ARCH"
  mkdir stage consumer project
  node prototype/stage.mjs probe stage notices
  node prototype/install-fixture.mjs stage consumer
  cd consumer
  test -x "node_modules/@ttokutake/unused-check-linux-$ARCH-musl/probe"
  # インストール後もライセンスと対象別の告知が完全に残ることを確認する。
  platform=node_modules/@ttokutake/unused-check-linux-$ARCH-musl
  cmp "$platform/THIRD_PARTY_NOTICES" ../notices
  cmp "$platform/probe" ../probe
  cmp "$platform/LICENSE" ../LICENSE
  cmp node_modules/@ttokutake/unused-check/LICENSE ../LICENSE
  cd ../project
  git init -q
  echo "<html></html>" > index.html
  echo "console.log(1)" > check.js
  git add .
  cli=../consumer/node_modules/.bin/unused-check
  status=0
  "$cli" --project --ci > result.json || status=$?
  cat result.json
  test "$status" = 1
  node -e "const r=require(\"./result.json\");if(r.errors!==1||r.findings[0].file!==\"check.js\")process.exit(1)"
  echo "<script type=\"module\" src=\"./check.js\"></script>" > index.html
  "$cli" --project --ci
  cat "../consumer/linux-$ARCH-musl.tgz" >&3
' > "${ARCHIVE_OUT:-$dir}/linux-$arch-musl.tgz"
