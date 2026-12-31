#!/usr/bin/env bash
# Reproducible WASM build for ResZ 0.3.1.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CRATE="$ROOT/rust/resz-core"
OUT="$ROOT/wasm"
SDK="${WASI_SDK:-}"
if [[ -z "$SDK" ]]; then
  if [[ -x /tmp/wasi-sdk-24.0-x86_64-linux/bin/clang ]]; then
    SDK=/tmp/wasi-sdk-24.0-x86_64-linux
  elif [[ -x /opt/wasi-sdk/bin/clang ]]; then
    SDK=/opt/wasi-sdk
  else
    echo "Set WASI_SDK to a wasi-sdk install (clang + sysroot)." >&2
    exit 1
  fi
fi
export WASI_SDK="$SDK"
rustup target add wasm32-unknown-unknown >/dev/null
if ! command -v wasm-bindgen >/dev/null; then
  cargo install wasm-bindgen-cli --version 0.2.100 --locked
fi
(
  cd "$CRATE"
  cargo build --release --target wasm32-unknown-unknown --features wasm
)
mkdir -p "$OUT"
wasm-bindgen --target web --out-dir "$OUT" \
  "$CRATE/target/wasm32-unknown-unknown/release/resz_core.wasm"
# Keep stable names for the TypeScript loader.
if [[ -f "$OUT/resz_core.js" ]]; then
  mv "$OUT/resz_core.js" "$OUT/resz.js"
fi
if [[ -f "$OUT/resz_core_bg.wasm" ]]; then
  mv "$OUT/resz_core_bg.wasm" "$OUT/resz.wasm"
fi
# Fix the wasm URL inside the generated glue if wasm-bindgen baked the old name.
if [[ -f "$OUT/resz.js" ]]; then
  sed -i 's/resz_core_bg\.wasm/resz.wasm/g' "$OUT/resz.js"
fi
echo "wrote $OUT/resz.wasm and $OUT/resz.js"
ls -l "$OUT"
