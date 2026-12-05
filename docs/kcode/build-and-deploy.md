# Building and deploying KCode

Personal build/deploy runbook for the fork. All commands run from the repo root.

## Prerequisites (macOS, arm64)

- Node 24+, `vp` (vite-plus), pnpm 11
- Rust toolchain (for `native/resource-monitor`): `rustup default stable`
- `xcrun` (iconutil) ships with Xcode CLT; `sips`, `hdiutil` are stock

## Desktop app (macOS, unsigned, personal use)

```sh
vp run dist:desktop:dmg:arm64
```

Produces `release/KCode-<version>-arm64.dmg` and `.zip`. The build:

1. builds web + server + desktop (`vp run build:desktop`),
2. stages the app, installs production deps,
3. compiles the resource-monitor Rust helper,
4. runs electron-builder (`CSC_IDENTITY_AUTO_DISCOVERY=false`, no signing,
   no notarization, no update feed).

Install locally:

```sh
hdiutil attach "release/KCode-<version>-arm64.dmg"
cp -R "/Volumes/KCode/KCode (Alpha).app" /Applications/
hdiutil detach "/Volumes/KCode"
xattr -dr com.apple.quarantine "/Applications/KCode (Alpha).app"
codesign --force --deep --sign - --timestamp=none "/Applications/KCode (Alpha).app"
```

The app bundles the server (`apps/server/dist/bin.mjs`) and spawns it on port 3773. State lives in `~/.kcode` (`KCODE_HOME`); the desktop's own data is
`~/Library/Application Support/kcode`. It never reads or writes `~/.t3`.

Dev desktop without a full build: `vp run build:desktop && vp run start:desktop`.

## Server/CLI archive (self-contained, for remote hosts)

```sh
node apps/server/scripts/cli.ts build-exe --target linux-x64
node scripts/build-cli-archive.ts --platform linux --arch x64 --version <version> --output-dir release-cli
```

The archive (`kcode-<version>-linux-x64.tar.gz`) contains the compiled
`kcode` binary and runtime layout.

## Daemon on a remote Linux host (komurin-2025)

On the Mac:

```sh
scp release-cli/kcode-<version>-linux-x64.tar.gz komurin-2025:/tmp/
```

On the host:

```sh
mkdir -p ~/.kcode/runtime/versions/<version>
tar -xzf /tmp/kcode-<version>-linux-x64.tar.gz -C ~/.kcode/runtime/versions/<version> --strip-components=1
echo <version> > ~/.kcode/runtime/versions/<version>/.install-complete   # marks the pinned runtime valid
mkdir -p ~/.local/bin
ln -sf ~/.kcode/runtime/versions/<version>/kcode ~/.local/bin/kcode
# node-pty ships no linux prebuilds; build its native module on the host once:
cd ~/.kcode/runtime/versions/<version>/node_modules/node-pty && npm exec --yes node-gyp rebuild
sudo loginctl enable-linger "$USER"
kcode service install          # writes the systemd user unit kcode.service
systemctl --user status kcode.service
```

The `.install-complete` sentinel matters: without it `kcode service install`
reconciles the runtime and tries to re-download the release archive (which
this fork does not publish).

`kcode service install` creates `~/.config/systemd/user/kcode.service`
(`kcode __service-launcher` -> `kcode serve --host 127.0.0.1`, port 3773).
Logs: `journalctl --user -u kcode.service`.

## Connecting

- From the KCode desktop app: Settings -> Connections -> Add environment, with
  the pairing URL printed by `kcode pair` on the host (direct URL over SSH
  forwarding: `ssh -L 3773:127.0.0.1:3773 komurin-2025`).
- Or from the CLI: `kcode connect <url>`.

The desktop's SSH auto-install flow expects published release archives this
fork does not host; install the archive by hand as above and pair directly.

## Tests

```sh
vp test                                      # package suites
vp run --filter kcode test                   # server suite (large)
vp run -r typecheck && vp lint
```

Pre-existing environment failures (unchanged from upstream baseline):
`scripts/build-desktop-artifact.test.ts` Windows payload probe; the
`apps/web/src/terminal/ghostty/*` WASM-loading tests; server suite has a
48-failure baseline recorded in `.fork-notes/` at fork time.

## iOS app (simulator build, personal use)

Prerequisites: Xcode, CocoaPods (`brew install cocoapods`). From the repo root:

```sh
cd apps/mobile
EXPO_NO_GIT_STATUS=1 npx expo prebuild --clean --platform ios --no-install
cd ios && pod install && cd ../..
node scripts/kcode-fix-ios-pbxproj.mjs      # xcodebuild rejects the prebuild project otherwise
cd apps/mobile/ios
xcodebuild -workspace KCode.xcworkspace -scheme KCode -configuration Release \
  -sdk iphonesimulator ARCHS=arm64 ONLY_ACTIVE_ARCH=YES \
  -derivedDataPath /tmp/kcode-ios-dd CODE_SIGNING_ALLOWED=NO build
xcrun simctl boot "iPhone 18 Pro" && open -a Simulator
xcrun simctl install "iPhone 18 Pro" /tmp/kcode-ios-dd/Build/Products/Release-iphonesimulator/KCode.app
xcrun simctl launch "iPhone 18 Pro" com.kcode.kcode
```

Notes:

- `ARCHS=arm64` is required for simulator builds: the vendored GhosttyKit
  xcframework has no x86_64 simulator slice, and with both archs selected
  CocoaPods finds no matching slice and the terminal module fails to build.
- For a device build, set your own team in Xcode and sign with your personal
  Apple ID (upstream's `appleTeamId` in `app.config.ts` cannot be used).
- The pbxproj fixup is needed after every `expo prebuild` (upstream template
  bug with xcodebuild's strict validation).
