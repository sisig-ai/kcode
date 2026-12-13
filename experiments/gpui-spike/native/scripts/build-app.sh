#!/bin/sh
# Build experiments/gpui-spike/native/dist/KCode GPUI.app
# (bundle id com.kcode.kcode.gpui) from the debug or release binary.
# The release path is the packaging contract used by package-poc.sh:
# Rust 1.100.0, --locked --bin kcode-gpui-spike, deployment target
# macOS 14.0, machine paths remapped, generated app icon, ad-hoc
# signing after assembly, then verify-app.sh.
#
# Usage: scripts/build-app.sh [--release]
# Environment: CARGO_TARGET_DIR and CARGO_PROFILE_DEV_DEBUG are pinned
# here so the target directory stays inside this crate and dev builds
# carry no debug info (disk limit).
set -eu
cd "$(dirname "$0")/.."

PROFILE=debug
CARGO_ARGS=""
case "${1:-}" in
  --release) PROFILE=release; CARGO_ARGS="--release" ;;
  "") ;;
  *) echo "usage: scripts/build-app.sh [--release]" >&2; exit 2 ;;
esac

# Pin the toolchain without letting rustup download one implicitly.
if command -v rustup >/dev/null 2>&1; then
  rustup toolchain list | grep -q '^1\.100\.0-' \
    || { echo "rust toolchain 1.100.0 is not installed; run: rustup toolchain install 1.100.0" >&2; exit 1; }
fi
echo "rust: $(cargo +1.100.0 --version)"
echo "rustc: $(rustc +1.100.0 --version)"

export MACOSX_DEPLOYMENT_TARGET=14.0
export CARGO_TARGET_DIR="$PWD/target"
export CARGO_PROFILE_DEV_DEBUG=0
export ZERO_AR_DATE=1

# Build stamp for the binary's option_env!("KCODE_GPUI_SHA"): export
# the short HEAD sha before the locked build. Taken from git only
# (never from the environment/caller) and validated as lowercase hex
# before it enters the build environment.
KCODE_GPUI_SHA=$(git rev-parse --short=10 HEAD)
case "$KCODE_GPUI_SHA" in
  ''|*[!0-9a-f]*) echo "build-app: invalid git sha: $KCODE_GPUI_SHA" >&2; exit 1 ;;
esac
export KCODE_GPUI_SHA

# Strip build-machine paths from the binary. Encoded rustflags keep
# paths containing spaces intact; longest prefixes come first.
SEP=$(printf '\037')
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo${SEP}--remap-path-prefix=$PWD=/kcode-gpui-spike${SEP}--remap-path-prefix=$HOME=/home"

cargo +1.100.0 build --locked $CARGO_ARGS --bin kcode-gpui-spike --manifest-path Cargo.toml

DIST="$PWD/dist"
APP="$DIST/KCode GPUI.app"
mkdir -p "$DIST"

# Assemble and sign in a staging bundle inside dist/, verify it, and
# only then swap it into place. A failed build leaves any existing
# dist app untouched; cleanup removes only our staging directory.
STAGE=$(mktemp -d "$DIST/.build-app.XXXXXX")
cleanup() {
  case "$STAGE" in
    "$DIST"/.build-app.*) rm -rf "$STAGE" ;;
    *) echo "refusing cleanup outside staging dir: $STAGE" >&2 ;;
  esac
}
trap cleanup EXIT

STAGED_APP="$STAGE/KCode GPUI.app"
mkdir -p "$STAGED_APP/Contents/MacOS" "$STAGED_APP/Contents/Resources"
cp "$CARGO_TARGET_DIR/$PROFILE/kcode-gpui-spike" "$STAGED_APP/Contents/MacOS/KCodeGPUI"
cp Info.plist "$STAGED_APP/Contents/Info.plist"
sh scripts/make-app-icon.sh "$STAGED_APP/Contents/Resources/AppIcon.icns"
cp assets/work/NOTICE.txt "$STAGED_APP/Contents/Resources/NOTICE.txt"
chmod +x "$STAGED_APP/Contents/MacOS/KCodeGPUI"

# Ad-hoc sign after assembly (local POC only; no Developer ID, no notarization).
codesign --force --deep --sign - "$STAGED_APP"

sh scripts/verify-app.sh "$STAGED_APP"

if [ -e "$APP" ]; then
  mv "$APP" "$STAGE/previous.app"
fi
mv "$STAGED_APP" "$APP"

echo "built $APP"
echo "run: open \"$APP\""
echo "benchmark: \"$APP/Contents/MacOS/KCodeGPUI\" --benchmark"
