# KCode

KCode is a fork of [T3 Code](https://github.com/pingdotgg/t3code) — the coding-agent platform by
Ping — with two non-negotiable changes:

1. **Zero telemetry.** Every code path that collects or transmits usage,
   diagnostic, or identifying data to any external service is deleted:
   the PostHog analytics client, the telemetry identity (which read
   `~/.codex/auth.json` and `~/.claude.json` to derive a stable identifier),
   all OpenTelemetry/OTLP export, and the cloud relay tracing. What stays is
   purely local: the process resource monitor shown in the Diagnostics UI,
   local NDJSON logs, and in-process metrics. See
   [`docs/kcode/telemetry-removal.md`](docs/kcode/telemetry-removal.md) for
   the complete inventory and the re-check greps.

2. **Its own name.** The product is KCode: binary `kcode`, packages `@kcode/*`,
   state under `~/.kcode` (`KCODE_HOME`), project config `kcode.json`, URL
   scheme `kcode://`, bundle id `com.kcode.kcode`, its own icons and
   wordmarks. It runs side by side with an existing T3 Code install and never
   reads or writes `~/.t3`.

## Why fork?

T3 Code is an excellent platform, and this fork changes as little of it as
possible. It exists because:

- **A coding agent that edits your files, runs your commands, and holds your
  credentials should not be reporting on you.** The defaults matter more than
  the toggles: a tool like this should ship with zero telemetry, not with
  telemetry on and an opt-out buried in settings.
- **Private tools deserve their own identity.** Sharing a brand, an update
  channel, and a state directory with a product you don't control couples
  your workflow to someone else's roadmap. KCode is a personal build, named
  for its owner, updated on its owner's schedule.
- **Upstream moves fast, and we want that.** The fork is a thin, systematic
  transformation on top of upstream — not a hard divergence — so it can track
  every upstream release. The `/update-from-upstream` skill merges upstream,
  re-applies the telemetry removal and the KCode rebrand, and verifies.
  See [`.agents/skills/update-from-upstream/SKILL.md`](.agents/skills/update-from-upstream/SKILL.md).

## What ships

- **KCode server + CLI** — `kcode serve`, `kcode pair`, `kcode service install`
  (systemd user daemon on Linux, launchd on macOS).
- **KCode desktop app for macOS** — unsigned, ad-hoc-signed personal builds.
- **KCode iOS app** — built from the same React Native codebase
  (simulator build verified; sign with your own team for devices).
- **The web client** — served by the server and bundled into the desktop app.

## How it stays up to date

```sh
git fetch upstream
git merge upstream/main --no-edit
node scripts/kcode-rebrand.mjs   # deterministic, idempotent
vp i && vp fmt && vp run -r typecheck && vp test
```

The rebrand is applied by [`scripts/kcode-rebrand.mjs`](scripts/kcode-rebrand.mjs),
a deterministic, idempotent script that only matches upstream naming, so an
already-rebranded tree comes out unchanged. Brand rasters regenerate from
[`scripts/generate-kcode-icons.py`](scripts/generate-kcode-icons.py).

## Development

Requires Node 24+, [vite-plus (`vp`)](https://github.com/voidzero-dev/vite-plus), pnpm 11, and a
Rust toolchain (for the resource monitor). Then:

```sh
vp i
vp run dev           # server + web
vp run dev:desktop   # Electron client
vp test              # test suites
```

Build recipes (desktop DMG, self-contained CLI archive, remote daemon,
iOS simulator app) are in
[`docs/kcode/build-and-deploy.md`](docs/kcode/build-and-deploy.md).

## Credits

KCode stands on the work of the T3 Code team and the many open-source
projects it builds on. All upstream MIT licensing is retained — see
[LICENSE](LICENSE) and the third-party notices. The upstream
`pingdotgg/t3code` repository remains the source of truth for everything
KCode is built on; this fork is published in the spirit of that license,
with gratitude and full attribution.
