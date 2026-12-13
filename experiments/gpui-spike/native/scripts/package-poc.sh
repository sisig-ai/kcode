#!/bin/sh
# Package the KCode GPUI POC for transfer to a MacBook Pro from this
# arm64 Mac mini: release build via build-app.sh --release (Rust
# 1.100.0, --locked --bin kcode-gpui-spike, MACOSX_DEPLOYMENT_TARGET
# 14.0, path remapping, ad-hoc signing, verify-app.sh), then zip the
# signed bundle with ditto as a staged archive, unzip-verify the
# staged archive in a disposable temp path containing spaces
# (signature, system linkage, minos), and only then promote it to
# dist/KCode-GPUI-POC-arm64.zip plus a SHA256 sidecar.
#
# Usage: scripts/package-poc.sh
set -eu
cd "$(dirname "$0")/.."

[ "$(uname -m)" = "arm64" ] \
  || { echo "package-poc: host must be arm64 (got $(uname -m))" >&2; exit 1; }

for tool in cargo ditto shasum codesign otool lipo sips iconutil python3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "package-poc: required tool not found: $tool" >&2; exit 1; }
done

DIST="$PWD/dist"
APP="$DIST/KCode GPUI.app"
ZIP_NAME="KCode-GPUI-POC-arm64.zip"
ZIP="$DIST/$ZIP_NAME"
SHA_NAME="$ZIP_NAME.sha256"

TMPDIR_NORM=${TMPDIR:-/tmp}
case "$TMPDIR_NORM" in
  */) ;;
  *) TMPDIR_NORM="$TMPDIR_NORM/" ;;
esac

TMPZIP="$DIST/.$ZIP_NAME.$$.tmp"
VERIFY_ROOT=""
cleanup() {
  if [ -n "$TMPZIP" ] && [ -e "$TMPZIP" ]; then
    rm -f "$TMPZIP"
  fi
  if [ -n "$VERIFY_ROOT" ]; then
    case "$VERIFY_ROOT" in
      "${TMPDIR_NORM}"kcode-gpui-poc-verify.*)
        rm -rf "$VERIFY_ROOT" ;;
      *) echo "package-poc: refusing cleanup outside verify temp dir: $VERIFY_ROOT" >&2 ;;
    esac
  fi
}
trap cleanup EXIT

mkdir -p "$DIST"
sh scripts/build-app.sh --release

# Normalize bundle timestamps (post-signing; mtimes are not covered by
# the code signature) so repeated ditto runs produce stable zips.
find "$APP" -exec touch -t 198001010000.00 {} +
sh scripts/verify-app.sh "$APP"

ditto -c -k --keepParent "$APP" "$TMPZIP"

# Unzip-verify the staged archive in a disposable temp path with
# spaces, before it is promoted under its distributable name. ditto
# extracts the archive, then the same verify-app.sh contract (strict
# codesign, system linkage, minos 14.0) runs against the extracted
# bundle. On failure the staged zip is cleaned up by the EXIT trap
# and no unverified archive is left at $ZIP.
VERIFY_ROOT=$(mktemp -d "${TMPDIR_NORM}kcode-gpui-poc-verify.XXXXXX")
UNZIP_DIR="$VERIFY_ROOT/unzip check"
mkdir -p "$UNZIP_DIR"
ditto -x -k "$TMPZIP" "$UNZIP_DIR"
sh scripts/verify-app.sh "$UNZIP_DIR/KCode GPUI.app"

mv "$TMPZIP" "$ZIP"

# Sidecar in `shasum -c` format, relative to dist/.
(cd "$DIST" && shasum -a 256 "$ZIP_NAME" > "$SHA_NAME")
echo "sha256: $(cat "$DIST/$SHA_NAME")"

echo "packaged $ZIP"
echo "sha256 sidecar: $DIST/$SHA_NAME"
echo "unzip-verified in disposable temp path with spaces: $UNZIP_DIR/KCode GPUI.app"
