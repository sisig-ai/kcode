# KCode

KCode is a private, zero-telemetry fork of [T3 Code](https://github.com/pingdotgg/t3code)
for personal use. It ships the same coding-agent platform — local server, web client,
and macOS desktop app — under the KCode name, with every piece of telemetry removed.

## What's different from upstream

- **Zero telemetry.** No analytics, no OTLP/tracing export, no telemetry identity,
  no crash reporting. Nothing leaves the machine except the traffic you initiate
  (providers, git, package installs, and a public model-manifest fetch).
  See `docs/kcode/telemetry-removal.md` for the full inventory.
- **KCode branding.** Binary `kcode`, packages `@kcode/*`, state in `~/.kcode`,
  project config `kcode.json`, env prefix `KCODE_*`.
- **Own visuals.** Brand rasters regenerate from `scripts/generate-kcode-icons.py`.
- **Updates from upstream via git**, not an update server:
  the `/update-from-upstream` skill merges `upstream` (fetch-only), re-applies the
  rebrand (`scripts/kcode-rebrand.mjs`) and the telemetry policy, and verifies.

## Development

```sh
vp i
vp run dev          # server + web
vp run dev:desktop  # electron client
vp test             # test suites
vp run -r typecheck
```

`vp` is [vite-plus](https://github.com/voidzero-dev/vite-plus). Node 24+. Rust
toolchain required for `native/resource-monitor` (desktop builds compile it).

## Building

```sh
vp run dist:desktop:dmg:arm64   # -> release/KCode-<version>-arm64.dmg (unsigned)
node apps/server/scripts/cli.ts build-exe --target <target>   # self-contained CLI/server archive
```

## State isolation

KCode keeps its state under `~/.kcode` (`KCODE_HOME` to override) and never touches
`~/.t3`, so it runs side by side with an existing T3 Code install. The desktop app's
data lives in `~/Library/Application Support/kcode`.

## License

Upstream MIT license retained — see [LICENSE](LICENSE). KCode changes are
Copyright (c) 2026 Kix Panganiban.
