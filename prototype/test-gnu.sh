#!/usr/bin/env bash
set -euo pipefail
# Debian 12 のローダーと CLI の最低 Node で、梱包済みの同一バイナリを起動する。
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) exit 2 ;;
esac
bin=prototype/target/release/unused-check-probe
readelf -d "$bin" | grep NEEDED
readelf -V "$bin" | grep 'Name: GLIBC_'
tar -C "$ARCHIVE_OUT" -cf - "linux-$arch-gnu.tgz" host-cli.tar.gz |
docker run --rm -i --network none --user node --cap-drop ALL --security-opt no-new-privileges \
  -e ARCH="$arch" node:22.12.0-bookworm@sha256:0e910f435308c36ea60b4cfd7b80208044d77a074d16b768a81901ce938a62dc sh -eu -c '
  cd /tmp
  tar -xf -
  test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.36"
  test "$(node -p process.arch)" = "$ARCH"
  dir=node_modules/@ttokutake/unused-check-linux-$ARCH-gnu
  mkdir -p "$dir" project
  tar -xzf host-cli.tar.gz
  tar -xzf "linux-$ARCH-gnu.tgz" -C "$dir" --strip-components=1
  cd project
  git init -q
  echo "<main></main>" > index.html
  git add index.html
  node ../package/launcher.cjs --files
'
