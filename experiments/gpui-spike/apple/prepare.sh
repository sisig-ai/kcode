#!/bin/sh
# Prepare a local patched zed-font-kit 0.3.0 for macOS in ./font-kit.
# Source is the exact published crate from the local cargo cache.
# Re-running replaces ./font-kit only when it is already a prepared copy.
# An unrecognized pre-existing destination is left untouched.
set -eu

cd "$(dirname "$0")"
APPLE_DIR=$(pwd)
DEST="$APPLE_DIR/font-kit"
EXPECTED_SHA256="45d338313a83b800bcf8a90080799024d0dcab5785127b2f2c28e5863c908c74"
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"

STAGE=""
cleanup_stage() {
    if [ -n "$STAGE" ] && [ -d "$STAGE" ] && [ ! -L "$STAGE" ]; then
        case "$STAGE" in
            "$APPLE_DIR"/.font-kit-stage.*)
                find "$STAGE" -depth -delete
                ;;
        esac
    fi
}
trap cleanup_stage EXIT

is_prepared_font_kit() {
    _dest="$1"
    [ -d "$_dest" ] && [ ! -L "$_dest" ] || return 1
    grep -Fq 'name = "zed-font-kit"' "$_dest/Cargo.toml" 2>/dev/null || return 1
    grep -Fq 'version = "0.3.0"' "$_dest/Cargo.toml" 2>/dev/null || return 1
    grep -Fq 'target_os = "macos", target_env = "ohos"' "$_dest/Cargo.toml" 2>/dev/null || return 1
    grep -Fq '    target_os = "macos",' "$_dest/src/sources/fs.rs" 2>/dev/null || return 1
    grep -Fq 'std::env::home_dir()' "$_dest/src/sources/fs.rs" 2>/dev/null || return 1
}

CRATE=$(ls "$CARGO_HOME_DIR"/registry/cache/*/zed-font-kit-0.3.0.crate 2>/dev/null | head -n 1)
if [ -z "$CRATE" ] || [ ! -f "$CRATE" ]; then
    echo "error: zed-font-kit-0.3.0.crate not found under $CARGO_HOME_DIR/registry/cache" >&2
    echo "  fetch it first with: cargo +1.100.0 info zed-font-kit@0.3.0" >&2
    exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA256=$(sha256sum "$CRATE" | awk '{print $1}')
else
    ACTUAL_SHA256=$(shasum -a 256 "$CRATE" | awk '{print $1}')
fi
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
    echo "error: checksum mismatch for $CRATE" >&2
    echo "  expected $EXPECTED_SHA256" >&2
    echo "  actual   $ACTUAL_SHA256" >&2
    exit 1
fi
echo "verified $CRATE"
echo "  sha256 $ACTUAL_SHA256"

STAGE=$(mktemp -d "$APPLE_DIR/.font-kit-stage.XXXXXX")
tar -xzf "$CRATE" -C "$STAGE"
STAGED="$STAGE/zed-font-kit-0.3.0"

test -f "$STAGED/Cargo.toml"
test -f "$STAGED/src/sources/fs.rs"

# Drop the dirs edge for macOS only (dirs -> dirs-sys -> option-ext, MPL-2.0,
# otherwise active on macOS via zed-font-kit's fs source). The macOS branch
# uses std::env::home_dir() instead. All other targets keep stock deps,
# including the Windows-only dwrote edge (inactive on macOS).
(cd "$STAGED" && patch -p1 < "$APPLE_DIR/patches/zed-font-kit.patch")

grep -Fq 'target_os = "macos", target_env = "ohos"' "$STAGED/Cargo.toml"
grep -Fq 'std::env::home_dir()' "$STAGED/src/sources/fs.rs"
# dirs::home_dir/dirs::data_dir remain only in the non-macOS branch of
# default_font_directories(), where the dirs dependency is retained.

if [ -e "$DEST" ] || [ -L "$DEST" ]; then
    if ! is_prepared_font_kit "$DEST"; then
        echo "error: $DEST exists and is not a prepared zed-font-kit copy; leaving it untouched" >&2
        echo "  remove or move it yourself, then re-run this script" >&2
        exit 1
    fi
    mv "$DEST" "$STAGE/previous"
fi
mv "$STAGED" "$DEST"

echo "prepared $DEST"
echo "patch [patch.crates-io] zed-font-kit = { path = \"<path-to>/experiments/gpui-spike/apple/font-kit\" } in the consuming crate."
