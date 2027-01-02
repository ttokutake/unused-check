#!/usr/bin/env bash
set -euo pipefail
# Ubuntu の新しい必須シンボルを取り込まないよう、配布先の下限でリンクする。
dir=$(mktemp -d)
mkdir "$dir/.cargo"
(cd "$dir" && cargo vendor --locked --manifest-path "$OLDPWD/prototype/Cargo.toml" vendor > .cargo/config.toml)
out=prototype/target/release
mkdir -p "$out"
tar -cf - -C prototype Cargo.toml Cargo.lock src -C "$dir" .cargo vendor |
docker run --rm -i --network none --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
  -e HOME=/tmp -e CARGO_HOME=/tmp/cargo -e EXPECTED="$(rustc -V)" \
  rust:1.101.0-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19 sh -eu -c '
  mkdir /tmp/build && cd /tmp/build
  tar -xf -
  test "$(rustc -V)" = "$EXPECTED"
  cargo build --frozen --release >&2
  cat target/release/unused-check-probe
' > "$dir/probe"
install -m 755 "$dir/probe" "$out/unused-check-probe"
