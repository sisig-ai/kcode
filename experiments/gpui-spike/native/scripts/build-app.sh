#!/bin/sh
# Build experiments/gpui-spike/native/dist/KCode GPUI.app
# (bundle id com.kcode.kcode.gpui) from the debug or release binary.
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

export CARGO_TARGET_DIR="$PWD/target"
export CARGO_PROFILE_DEV_DEBUG=0

cargo +1.100.0 build --locked $CARGO_ARGS --manifest-path Cargo.toml

APP="$PWD/dist/KCode GPUI.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$CARGO_TARGET_DIR/$PROFILE/kcode-gpui-spike" "$APP/Contents/MacOS/KCodeGPUI"
cp Info.plist "$APP/Contents/Info.plist"
chmod +x "$APP/Contents/MacOS/KCodeGPUI"

# Ad-hoc sign (local spike only; no Developer ID, no notarization).
codesign --force --deep --sign - "$APP"

echo "built $APP"
echo "run: open \"$APP\""
echo "benchmark: \"$APP/Contents/MacOS/KCodeGPUI\" --benchmark"
