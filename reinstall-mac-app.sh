#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: ./reinstall-mac-app.sh [--build] [--dmg <path>] [--no-open]

Installs the local macOS arm64 KCode desktop app from a DMG in release/.

  --build        Build the DMG first (vp run dist:desktop:dmg:arm64)
  --dmg <path>   Install this DMG instead of auto-detecting one
  --no-open      Do not launch the app after installing
  -h, --help     Show this help
EOF
}

BUILD=0
OPEN_APP=1
DMG=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --build) BUILD=1 ;;
    --no-open) OPEN_APP=0 ;;
    --dmg)
      [ "$#" -ge 2 ] || { echo "Error: --dmg requires a path." >&2; usage >&2; exit 1; }
      DMG="$2"
      [ -f "$DMG" ] || { echo "Error: DMG not found: $DMG" >&2; exit 1; }
      DMG="$(cd "$(dirname "$DMG")" && pwd)/$(basename "$DMG")"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Error: unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

cd "$ROOT"

if [ "$BUILD" -eq 1 ]; then
  echo "Building desktop DMG..."
  vp run dist:desktop:dmg:arm64
fi

if [ -z "$DMG" ]; then
  VERSION="$(node -p 'require("./apps/server/package.json").version')"
  if [ -f "release/KCode-${VERSION}-arm64.dmg" ]; then
    DMG="release/KCode-${VERSION}-arm64.dmg"
  else
    DMG="$(ls -t release/KCode-*-arm64.dmg 2>/dev/null | head -n1 || true)"
  fi
  [ -n "$DMG" ] || { echo "No DMG found in release/. Run with --build to build one." >&2; exit 1; }
fi

echo "Attaching $DMG..."
MOUNT="$(hdiutil attach -nobrowse -noautoopen "$DMG" | awk -F'\t' '/\/Volumes\// {print $NF}' | tail -n1)"
[ -n "$MOUNT" ] && [ -d "$MOUNT" ] || { echo "Error: could not mount $DMG" >&2; exit 1; }

cleanup() {
  if [ -n "${MOUNT:-}" ] && [ -d "${MOUNT:-}" ]; then
    hdiutil detach "$MOUNT" -quiet || true
  fi
}
trap cleanup EXIT

APP_SRC="$(find "$MOUNT" -maxdepth 1 -name '*.app' -print -quit)"
[ -n "$APP_SRC" ] || { echo "Error: no .app found in $MOUNT" >&2; exit 1; }

APP_NAME="$(basename "$APP_SRC" .app)"
DEST="/Applications/$APP_NAME.app"

is_running() {
  [ "$(osascript -e "application \"$APP_NAME\" is running" 2>/dev/null || echo false)" = "true" ]
}

if is_running; then
  echo "Quitting $APP_NAME..."
  osascript -e "tell application \"$APP_NAME\" to quit" >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do
    is_running || break
    sleep 0.5
  done
  if is_running; then
    echo "Error: $APP_NAME did not quit. Quit it with Cmd+Q and run again." >&2
    exit 1
  fi
fi

echo "Installing $DEST..."
rm -rf "$DEST"
cp -R "$APP_SRC" /Applications/
hdiutil detach "$MOUNT" -quiet
MOUNT=""

xattr -dr com.apple.quarantine "$DEST" || true
codesign --force --deep --sign - --timestamp=none "$DEST"

if [ "$OPEN_APP" -eq 1 ]; then
  open -a "$DEST"
fi

echo
echo "Installed: $DEST"
echo "DMG:       $DMG"
if [ "$OPEN_APP" -eq 1 ]; then
  echo "Launched:  yes"
else
  echo "Launched:  no"
fi
