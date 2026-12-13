#!/bin/sh
# Package the KCode GPUI POC for transfer to a MacBook Pro from this
# arm64 Mac mini: release build via build-app.sh --release (Rust
# 1.100.0, --locked --bin kcode-gpui-spike, MACOSX_DEPLOYMENT_TARGET
# 14.0, path remapping, ad-hoc signing, verify-app.sh), then zip the
# signed bundle with ditto as a staged archive, unzip-verify the
# staged archive in a disposable temp path containing spaces
# (signature, system linkage, minos), and only then promote it to
# dist/KCode-GPUI-POC-arm64-<shortsha>.zip plus its SHA256 sidecar,
# where <shortsha> is `git rev-parse --short=10 HEAD` captured
# before the build and rechecked after it (build-app.sh embeds the
# same stamp in the binary). The legacy fixed-name archive
# dist/KCode-GPUI-POC-arm64.zip and its sidecar are never
# read or modified by this script.
#
# Usage: scripts/package-poc.sh
set -eu
cd "$(dirname "$0")/.."

[ "$(uname -m)" = "arm64" ] \
  || { echo "package-poc: host must be arm64 (got $(uname -m))" >&2; exit 1; }

for tool in cargo ditto shasum codesign otool lipo sips iconutil python3 awk; do
  command -v "$tool" >/dev/null 2>&1 || { echo "package-poc: required tool not found: $tool" >&2; exit 1; }
done

DIST="$PWD/dist"
APP="$DIST/KCode GPUI.app"

# Stamp the archive with the HEAD it is built from. Hex-validated
# the same way build-app.sh validates its embedded KCODE_GPUI_SHA.
SHORTSHA=$(git rev-parse --short=10 HEAD)
case "$SHORTSHA" in
  ''|*[!0-9a-f]*) echo "package-poc: invalid git short sha: $SHORTSHA" >&2; exit 1 ;;
esac
ZIP_NAME="KCode-GPUI-POC-arm64-$SHORTSHA.zip"
ZIP="$DIST/$ZIP_NAME"
SHA_NAME="$ZIP_NAME.sha256"

# Exact-name guard: the stamped name only, never the legacy fixed
# name (whose zip/sidecar stay untouched unconditionally).
if [ "$ZIP_NAME" = "KCode-GPUI-POC-arm64.zip" ]; then
  echo "package-poc: refusing legacy fixed zip name: $ZIP_NAME" >&2
  exit 1
fi

# Fail closed before any build: never overwrite a stamped zip or
# sidecar from an earlier run. -L catches dangling symlinks that
# -e alone would miss. Promotion below is also no-replace, so an
# archive created concurrently after this check is not clobbered.
if [ -e "$ZIP" ] || [ -L "$ZIP" ] || [ -e "$DIST/$SHA_NAME" ] || [ -L "$DIST/$SHA_NAME" ]; then
  echo "package-poc: refusing to overwrite existing stamped zip or sidecar: $ZIP_NAME / $SHA_NAME (in $DIST)" >&2
  exit 1
fi

TMPDIR_NORM=${TMPDIR:-/tmp}
case "$TMPDIR_NORM" in
  */) ;;
  *) TMPDIR_NORM="$TMPDIR_NORM/" ;;
esac

TMPZIP="$DIST/.$ZIP_NAME.$$.tmp"
TMPSHA="$DIST/.$SHA_NAME.$$.tmp"
VERIFY_ROOT=""
cleanup() {
  if [ -n "$TMPZIP" ] && [ -e "$TMPZIP" ]; then
    rm -f "$TMPZIP"
  fi
  if [ -n "$TMPSHA" ] && [ -e "$TMPSHA" ]; then
    rm -f "$TMPSHA"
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

# build-app.sh embeds its own `git rev-parse --short=10 HEAD` stamp
# in the binary, captured at build start. If HEAD moved at any
# point during the build (shared branch), the stamped archive name
# would lie about the binary inside it; refuse and ask for a rerun.
SHORTSHA_AFTER=$(git rev-parse --short=10 HEAD)
if [ "$SHORTSHA_AFTER" != "$SHORTSHA" ]; then
  echo "package-poc: HEAD moved during build ($SHORTSHA -> $SHORTSHA_AFTER); refusing mismatched stamped archive, rerun" >&2
  exit 1
fi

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

# Promote by hard link, not rename: link(2) fails rather than
# replacing a $ZIP created concurrently since the pre-build guard.
# $TMPZIP and $ZIP are both in $DIST, so they share a filesystem.
ln "$TMPZIP" "$ZIP"
rm -f "$TMPZIP"
TMPZIP=""

# Sidecar in `shasum -c` format, relative to dist/, written via a
# temp file + no-replace link so a failure cannot leave a truncated
# sidecar next to the promoted zip, and a concurrently created
# sidecar is never replaced. Then verify the sidecar records the
# exact stamped name and checksum before reporting success.
(cd "$DIST" && shasum -a 256 "$ZIP_NAME" > "$TMPSHA")
ln "$TMPSHA" "$DIST/$SHA_NAME"
rm -f "$TMPSHA"
TMPSHA=""
(cd "$DIST" && shasum -a 256 -c "$SHA_NAME" >/dev/null)
RECORDED_NAME=$(awk '{print $2}' "$DIST/$SHA_NAME")
RECORDED_NAME=${RECORDED_NAME#\*}
[ "$RECORDED_NAME" = "$ZIP_NAME" ] \
  || { echo "package-poc: sidecar name mismatch: got '$RECORDED_NAME' want '$ZIP_NAME'" >&2; exit 1; }
[ -f "$ZIP" ] \
  || { echo "package-poc: missing stamped zip after promotion: $ZIP" >&2; exit 1; }
echo "sha256: $(cat "$DIST/$SHA_NAME")"

echo "packaged $ZIP"
echo "sha256 sidecar: $DIST/$SHA_NAME"
echo "legacy fixed archive left untouched: $DIST/KCode-GPUI-POC-arm64.zip (+ .sha256)"
echo "unzip-verified in disposable temp path with spaces: $UNZIP_DIR/KCode GPUI.app"
