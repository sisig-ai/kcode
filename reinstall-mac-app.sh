#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DEFAULT_REMOTE="kixpanganiban@komurin-caribou"
SSH_OPTS=(-o BatchMode=yes -o ServerAliveInterval=30)

usage() {
  cat <<'EOF'
Usage: ./reinstall-mac-app.sh [--build] [--dmg <path>] [--no-open]
                              [--no-remote] [--remote <target>] [--remote-only]

Installs the local macOS arm64 KCode desktop app from a DMG in release/, and
updates the remote Linux KCode server to the local git HEAD.

  --build             Build the DMG first (vp run dist:desktop:dmg:arm64)
  --dmg <path>        Install this DMG instead of auto-detecting one
  --no-open           Do not launch the app after installing
  --no-remote         Skip the remote server update
  --remote <target>   SSH target for the remote update
                      (default: kixpanganiban@komurin-caribou)
  --remote-only       Only update the remote server; skip DMG build, DMG
                      detection and local install
  -h, --help          Show this help
EOF
}

BUILD=0
OPEN_APP=1
DMG=""
DO_REMOTE=1
REMOTE_ONLY=0
REMOTE="$DEFAULT_REMOTE"
REMOTE_SUMMARY="skipped"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --build) BUILD=1 ;;
    --no-open) OPEN_APP=0 ;;
    --no-remote) DO_REMOTE=0 ;;
    --remote-only) REMOTE_ONLY=1 ;;
    --remote)
      [ "$#" -ge 2 ] || { echo "Error: --remote requires a target." >&2; usage >&2; exit 1; }
      REMOTE="$2"
      shift
      ;;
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

if [ "$REMOTE_ONLY" -eq 1 ] && [ "$DO_REMOTE" -eq 0 ]; then
  echo "Error: --remote-only cannot be combined with --no-remote." >&2
  usage >&2
  exit 1
fi

cd "$ROOT"

update_remote() {
  local sha short origin

  sha="$(git rev-parse HEAD)"
  short="${sha:0:12}"
  origin="$(git remote get-url origin)"

  if [ -n "$(git status --porcelain)" ]; then
    echo "Warning: uncommitted changes are not deployed." >&2
  fi

  echo "Updating remote server $REMOTE at $short..."

  ssh "${SSH_OPTS[@]}" "$REMOTE" bash -s -- "$origin" <<'CLONE'
set -euo pipefail

origin="$1"
[ -d "$HOME/.kcode-build/kcode/.git" ] || git clone "$origin" "$HOME/.kcode-build/kcode"
CLONE

  GIT_SSH_COMMAND="ssh ${SSH_OPTS[*]}" \
    git push --quiet --force "$REMOTE:.kcode-build/kcode" "$sha:refs/heads/kcode-deploy"

  echo "Building on $REMOTE..."
  ssh "${SSH_OPTS[@]}" "$REMOTE" bash -s -- "$sha" <<'REMOTE'
set -euo pipefail

SHA="$1"
export PATH="$HOME/.local/share/vite-plus/bin:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"
cd "$HOME/.kcode-build/kcode"
git checkout --quiet --detach "$SHA"
export VP_NODE_VERSION="$(node -p 'require("./package.json").engines.node')"
V="$(node -p 'require("./apps/server/package.json").version')"

LOGS="$HOME/.kcode-build/logs"
mkdir -p "$LOGS"

run() {
  local name="$1"
  shift
  if ! "$@" >"$LOGS/$name.log" 2>&1; then
    echo "Remote step failed: $name" >&2
    tail -n 40 "$LOGS/$name.log" >&2
    exit 1
  fi
}

run install vp i
run build vp run --filter kcode build
run build-exe node apps/server/scripts/cli.ts build-exe
run resource-monitor vp run build:resource-monitor

RM="$HOME/.kcode-build/resource-monitor"
rm -rf "$RM"
mkdir -p "$RM"
cp native/resource-monitor/target/release/kcode-resource-monitor "$RM/"
run archive node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$V" \
  --resource-monitor-dir "$RM" --output-dir "$HOME/.kcode-build/release-cli"

echo "Installing..."
ARCHIVE="$HOME/.kcode-build/release-cli/kcode-$V-linux-x64.tar.gz"
VERSIONS="$HOME/.kcode/runtime/versions"
NEW="$VERSIONS/.$V.new"
rm -rf "$NEW"
mkdir -p "$NEW"
tar -xzf "$ARCHIVE" -C "$NEW" --strip-components=1
echo "$V" > "$NEW/.install-complete"
echo "$SHA" > "$NEW/.kcode-commit"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
systemctl --user stop kcode.service 2>/dev/null || true
rm -rf "$VERSIONS/$V"
mv "$NEW" "$VERSIONS/$V"
mkdir -p "$HOME/.local/bin"
ln -sf "$VERSIONS/$V/kcode" "$HOME/.local/bin/kcode"
"$HOME/.local/bin/kcode" service install
systemctl --user restart kcode.service
systemctl --user is-active kcode.service
REMOTE

  REMOTE_SUMMARY="$REMOTE at $short"
  echo "Remote: $REMOTE at $short"
}

if [ "$REMOTE_ONLY" -eq 0 ] && [ "$BUILD" -eq 1 ]; then
  echo "Building desktop DMG..."
  vp run dist:desktop:dmg:arm64
fi

if [ "$DO_REMOTE" -eq 1 ]; then
  update_remote
fi

if [ "$REMOTE_ONLY" -eq 1 ]; then
  echo
  echo "Remote:    $REMOTE_SUMMARY"
  exit 0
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
echo "Remote:    $REMOTE_SUMMARY"
