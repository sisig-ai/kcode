#!/bin/sh
# Verify a built "KCode GPUI.app" bundle against the PK-009 contract:
# exact bundle name/id, LSMinimumSystemVersion 14.0, arm64 executable
# whose LC_BUILD_VERSION minos is 14.0, no URL scheme, no rpaths, and
# only system linkage (otool -L), plus a strict deep codesign check.
#
# Usage: scripts/verify-app.sh "<path/to/KCode GPUI.app>"
set -eu

APP=${1:-}
if [ -z "$APP" ] || [ "$#" -ne 1 ]; then
  echo "usage: scripts/verify-app.sh '<path/to/KCode GPUI.app>'" >&2
  exit 2
fi

fail() {
  echo "verify failed: $*" >&2
  exit 1
}

BIN="$APP/Contents/MacOS/KCodeGPUI"
PLIST="$APP/Contents/Info.plist"
ICON="$APP/Contents/Resources/AppIcon.icns"

[ "$(basename "$APP")" = "KCode GPUI.app" ] || fail "app must be named 'KCode GPUI.app', got '$APP'"
[ -f "$BIN" ] || fail "missing executable $BIN"
[ -x "$BIN" ] || fail "executable is not executable: $BIN"
[ -f "$PLIST" ] || fail "missing $PLIST"
[ -f "$ICON" ] || fail "missing app icon $ICON"

plist_get() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" 2>/dev/null
}

[ "$(plist_get CFBundleIdentifier)" = "com.kcode.kcode.gpui" ] \
  || fail "CFBundleIdentifier must be com.kcode.kcode.gpui, got '$(plist_get CFBundleIdentifier)'"
[ "$(plist_get CFBundleName)" = "KCode GPUI" ] \
  || fail "CFBundleName must be 'KCode GPUI', got '$(plist_get CFBundleName)'"
[ "$(plist_get CFBundleExecutable)" = "KCodeGPUI" ] \
  || fail "CFBundleExecutable must be KCodeGPUI, got '$(plist_get CFBundleExecutable)'"
[ "$(plist_get CFBundleIconFile)" = "AppIcon.icns" ] \
  || fail "CFBundleIconFile must be AppIcon.icns, got '$(plist_get CFBundleIconFile)'"
LSMIN=$(plist_get LSMinimumSystemVersion)
[ "$LSMIN" = "14.0" ] || fail "LSMinimumSystemVersion must be 14.0, got '$LSMIN'"

if /usr/libexec/PlistBuddy -c "Print :CFBundleURLTypes" "$PLIST" >/dev/null 2>&1; then
  fail "CFBundleURLTypes present; this POC must declare no URL scheme"
fi

# arm64 only (the POC target is an arm64 Mac mini; no fat/x86_64 binary).
ARCHES=$(lipo -info "$BIN" 2>/dev/null) || fail "lipo failed on $BIN"
case "$ARCHES" in
  *arm64*) ;;
  *) fail "executable is not arm64: $ARCHES" ;;
esac
case "$ARCHES" in
  *x86_64*) fail "executable contains x86_64; POC ship must be arm64 only: $ARCHES" ;;
esac

# Minimum OS from Mach-O load commands. LC_BUILD_VERSION must be present
# (platform 1 = macOS) with minos 14.0; a legacy LC_VERSION_MIN_MACOSX
# block, if ever emitted, must agree.
LOAD=$(otool -l "$BIN") || fail "otool -l failed on $BIN"

if printf '%s\n' "$LOAD" | grep -q 'LC_RPATH'; then
  fail "unexpected LC_RPATH in executable (no embedded frameworks are expected)"
fi

minos_for() {
  # $1 = load command name; prints its minos value, empty if absent.
  printf '%s\n' "$LOAD" | awk -v want="$1" '
    $1 == "cmd" { cmd = $2 }
    cmd == want && $1 == "minos" { print $2; exit }
  '
}
platform_for() {
  printf '%s\n' "$LOAD" | awk -v want="$1" '
    $1 == "cmd" { cmd = $2 }
    cmd == want && $1 == "platform" { print $2; exit }
  '
}

BUILD_MINOS=$(minos_for LC_BUILD_VERSION)
[ -n "$BUILD_MINOS" ] || fail "no LC_BUILD_VERSION minos in $BIN"
[ "$(platform_for LC_BUILD_VERSION)" = "1" ] \
  || fail "LC_BUILD_VERSION platform must be 1 (macOS), got '$(platform_for LC_BUILD_VERSION)'"
case "$BUILD_MINOS" in
  14.0|14.0.0) ;;
  *) fail "LC_BUILD_VERSION minos must be 14.0, got '$BUILD_MINOS'" ;;
esac
LEGACY_MINOS=$(minos_for LC_VERSION_MIN_MACOSX)
if [ -n "$LEGACY_MINOS" ]; then
  case "$LEGACY_MINOS" in
    14.0|14.0.0) ;;
    *) fail "LC_VERSION_MIN_MACOSX minos must be 14.0, got '$LEGACY_MINOS'" ;;
  esac
fi

# No embedded-framework payload is expected in this POC.
if [ -d "$APP/Contents/Frameworks" ] && [ -n "$(ls -A "$APP/Contents/Frameworks" 2>/dev/null)" ]; then
  fail "Contents/Frameworks is not empty; expected a self-contained executable only"
fi

# System linkage only. The first otool -L line is the executable itself;
# every dependency must live under /System/Library or /usr/lib. Anything
# else (homebrew, build-machine paths, @rpath/@executable_path, relative
# paths) rejects the POC ship.
DEPS=$(otool -L "$BIN") || fail "otool -L failed on $BIN"
printf '%s\n' "$DEPS" | tail -n +2 | while IFS= read -r line; do
  [ -n "$(printf '%s' "$line" | tr -d ' \t')" ] || continue
  lib=$(printf '%s' "$line" | awk '{print $1}')
  case "$lib" in
    /System/Library/*|/usr/lib/*) ;;
    *) echo "verify failed: non-system dependency '$lib'" >&2; exit 1 ;;
  esac
done

codesign --verify --deep --strict "$APP" >/dev/null \
  || fail "codesign --verify --deep --strict failed for $APP"

echo "verified $APP (bundle com.kcode.kcode.gpui, LSMinimumSystemVersion 14.0, LC_BUILD_VERSION minos $BUILD_MINOS, arm64, system linkage only, no URL scheme, codesign strict OK)"
