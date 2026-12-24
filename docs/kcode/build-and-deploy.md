# Building and deploying KCode

Personal build/deploy runbook for the fork. All commands run from the repo root.

## Prerequisites (macOS, arm64)

- Node 26.13.1, `vp` (vite-plus), pnpm 12.14.0 (`engines.node` and `packageManager` in `package.json`)
- Rust toolchain (for `native/resource-monitor`): `rustup default stable`
- `xcrun` ships with Xcode CLT; `sips` and `hdiutil` are stock. When Xcode 26 or newer provides `actool`, macOS packaging compiles the channel's `app-icon.icon` Composer project for the native macOS 26 icon and still bundles the checked-in full-resolution `.icns` for older macOS; without `actool` 26 it falls back to the `.icns` alone. Neither path calls `iconutil`

## Desktop app (macOS, unsigned, personal use)

```sh
vp run dist:desktop:dmg:arm64
```

Produces `release/KCode-<version>-arm64.dmg` and `.zip`. `<version>` is `version` in
`apps/server/package.json`; a single `vX.Y.Z` tag on HEAD replaces it.

A local build uses `productName` from `apps/desktop/package.json`, so it is named
`KCode (Beta)`; only versions ending in `-nightly.YYYYMMDD.N` become
`KCode (Nightly)`. The build:

1. builds web + server + desktop (`vp run build:desktop`),
2. stages the app, installs production deps,
3. compiles the resource-monitor Rust helper,
4. runs electron-builder (`CSC_IDENTITY_AUTO_DISCOVERY=false`, no signing,
   no notarization, no update feed).

Install locally:

`reinstall-mac-app.sh` (local-only, not tracked in git) does all of it: quits the app, mounts the DMG, replaces
the installed copy, strips quarantine, ad-hoc signs, and relaunches.

It also updates the remote Linux server to the local git HEAD by default: it
pushes the commit to `~/.kcode-build/kcode` on the host, builds there, installs
the runtime, and restarts `kcode.service`. This runs before the app is quit, so
a failed remote update leaves the local app untouched.

```sh
./reinstall-mac-app.sh               # update the remote server, then install the DMG
./reinstall-mac-app.sh --build       # build the DMG first, then remote update, then install
./reinstall-mac-app.sh --no-remote   # only the local install
./reinstall-mac-app.sh --remote-only # only the remote update
```

Pass `--dmg <path>` for a specific DMG, `--no-open` to skip the relaunch, or
`--remote <target>` to use another SSH target (default `kixpanganiban@komurin-caribou`).

Manually:

Quit KCode (Cmd+Q) before installing over an existing copy. Replace the old app
instead of copying into it; its state in `~/.kcode` is kept.

```sh
# The mounted volume name is the DMG title: "<app name> <version> Installer".
hdiutil attach "release/KCode-<version>-arm64.dmg"
rm -rf "/Applications/KCode (Beta).app"
cp -R "/Volumes/KCode (Beta) <version> Installer/KCode (Beta).app" /Applications/
hdiutil detach "/Volumes/KCode (Beta) <version> Installer"
xattr -dr com.apple.quarantine "/Applications/KCode (Beta).app"
codesign --force --deep --sign - --timestamp=none "/Applications/KCode (Beta).app"
```

The `xattr` and `codesign` lines are required for an unsigned local build;
without them Gatekeeper blocks the app.

The app bundles the server (`apps/server/dist/bin.mjs`) and starts it on port 3773,
or the next free port if that one is taken. State lives in `~/.kcode` (`KCODE_HOME`);
the desktop's own data is `~/Library/Application Support/kcode-v2`. It never reads
or writes `~/.t3`.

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
# node-pty ships linux-x64 and linux-arm64 prebuilds, and the archive keeps only the
# target's, so rebuilding is not normally needed; only if this host cannot load it:
cd ~/.kcode/runtime/versions/<version>/node_modules/node-pty && npm exec --yes node-gyp rebuild
sudo loginctl enable-linger "$USER"
kcode service install          # writes the systemd user unit kcode.service
systemctl --user status kcode.service
```

The `.install-complete` sentinel matters: without it `kcode service install`
reconciles the runtime and tries to re-download the release archive (which
this fork does not publish).

`kcode service install` creates `~/.config/systemd/user/kcode.service`. The unit runs
the pinned `kcode __service-launcher`, which runs `kcode serve` on port 3773. A new
service writes `KCODE_LAN=false` to `~/.kcode/service.env`, so it listens on
127.0.0.1 only until `kcode up --lan`.

The unit appends stdout to `~/.kcode/userdata/logs/boot-service.log`.
`journalctl --user -u kcode.service` shows only unit start and stop.

## Daemon on komurin-caribou (auto-updated)

`reinstall-mac-app.sh` updates this host by default, so there is no manual copy
step. It builds on the host and restarts `kcode.service`.

Use SSH user `kixpanganiban`. Tailscale SSH refuses `kix` on this host.

One-time host setup:

```sh
curl -fsSL https://vite.plus | bash            # Vite+
curl -fsSL https://sh.rustup.rs | sh -s -- --profile minimal
sudo apt-get install patchelf                   # the archive step needs it
mkdir -p ~/.kcode
printf 'KCODE_LAN=true\nKCODE_PORT=3774\n' > ~/.kcode/service.env
```

Port 3774, not 3773: upstream T3 Code already uses 3773 there.

`kcode pair` prints the VM's NAT address, not its Tailnet address. Use
`komurin-caribou.tail0799a3.ts.net:3774` in the pairing URL.

## Connecting

- From the KCode desktop app: Settings -> Connections -> Add environment, with
  the pairing URL printed by `kcode pair` on the host (direct URL over SSH
  forwarding: `ssh -L 3773:127.0.0.1:3773 komurin-2025`).
- Or from the CLI: `kcode environment link <url> --pairing-code <code>`, with the
  `Token:` line from `kcode pair` as the code.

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

- `ARCHS=arm64` keeps the simulator build on arm64: the vendored
  `ghostty-vt.xcframework` (`apps/mobile/modules/kcode-terminal/Vendor/libghostty-vt`)
  ships only `ios-arm64` and `ios-arm64-simulator`, and the module's podspec
  excludes x86_64 for the simulator.
- For a device build, set your own team in Xcode and sign with your personal
  Apple ID (upstream's `appleTeamId` in `app.config.ts` cannot be used).
- The pbxproj fixup is needed after every `expo prebuild` (upstream template
  bug with xcodebuild's strict validation).
