<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/brand/lockup-light.svg" />
    <img src="./assets/brand/lockup-light.svg" height="56" alt="KCode" />
  </picture>
</h1>

<p align="center">A minimal GUI for the coding agents on your machine, with no telemetry.</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/readme/hero-light.webp" />
    <img src="./.github/readme/hero-light.webp" width="100%" alt="KCode with a Suite, projects, and a finished coding thread beside its diff" />
  </picture>
</p>

KCode is a fork of [T3 Code](https://github.com/pingdotgg/t3code), a minimal GUI for coding agents. It tracks upstream closely and carries the changes listed below. KCode is an independent fork and is not affiliated with or endorsed by the upstream project.

KCode runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, KCode can drive it.

## What this fork changes

- **No telemetry.** Every code path that collected or transmitted usage, diagnostic, or identifying data has been removed: the PostHog analytics client, the telemetry identity, all OpenTelemetry/OTLP export, and the cloud relay tracing. What remains is local-only, such as the process monitor in the Diagnostics view and local logs. See the [removal inventory](./docs/kcode/telemetry-removal.md).
- **Maestro.** A built-in chief-of-staff agent in its own panel on desktop, web, and mobile. It runs your coding agents across threads, projects, and linked machines: it starts and steers threads, reads their progress back with links, and remembers durable preferences. It never touches code itself — it has no shell and no file edits, so every change arrives through a thread you can inspect.
- **Its own name and state.** The binary is `kcode`, packages are `@kcode/*`, state lives in `~/.kcode` (`KCODE_HOME`), project config is `kcode.json`, and the bundle id is `com.kcode.kcode`. It never reads or writes `~/.t3`, so it can sit beside an upstream install on the same machine.
- **Updates come from upstream over git, not an update server.** The [`/update-from-upstream` skill](./.agents/skills/update-from-upstream/SKILL.md) merges upstream, re-applies the rebrand and the telemetry removal, and verifies the result.

## What you get

- **Your subscriptions.** KCode does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or KCode Connect ([remote access](./docs/user/remote-access.md)).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request without leaving the app.
- **Fast.** Performance is a product requirement here, not an afterthought.
- **Open.** The source code is MIT licensed. If you don't like something, fork it under your own branding (see [License and trademarks](#license-and-trademarks)).

## Install

KCode is built and run from source. This fork does not publish installers, store builds, or packages, and it has no update server; new versions arrive by merging upstream, as described above.

You need Git and [Vite+](https://viteplus.dev/guide/), which provides the Node version pinned in `package.json`. Desktop builds also need a Rust toolchain for the resource monitor.

```bash
git clone https://github.com/sisig-ai/kcode.git
cd kcode
vp i
vp run dev
```

Open the pairing URL that the dev runner prints. For a container setup instead, see the [dev container](./docs/operations/01_devcontainer.md).

### Desktop app

Build a local, unsigned app for your platform:

```bash
vp run dist:desktop:dmg    # macOS
vp run dist:desktop:win    # Windows
vp run dist:desktop:linux  # Linux
```

Artifacts land in `release/`. The [build and deploy runbook](./docs/kcode/build-and-deploy.md) covers the platform prerequisites, installing the macOS app, and running the server or CLI on a remote Linux host.

### Mobile app

The iOS and Android clients are built from this repository, not installed from a store. Start with [mobile development](./docs/internals/13_mobile-development.md); the runbook has the [iOS simulator recipe](./docs/kcode/build-and-deploy.md#ios-app-simulator-build-personal-use). Then connect the client to your server over [remote access](./docs/user/remote-access.md).

### Sign in to an agent

KCode needs one agent that is installed and signed in on the machine running the server. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. [Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## Documentation

- [User guide](./docs/user/README.md)
- [CLI reference (`kcode`)](./docs/user/cli.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [Subagents and delegation](./docs/user/subagents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

KCode is maintained for personal use, and it follows the [contribution policy](./CONTRIBUTING.md) it inherited from upstream: bug fixes are welcome, new features are not. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.

To work on the code, use the [development runbook](./docs/operations/00_development.md#first-checkout); the [architecture overview](./docs/internals/01_architecture.md) explains how it fits together.

## License and trademarks

The source code in this repository is licensed under the [MIT License](./LICENSE), with the copyright held as stated in that file. KCode is an independent fork; it is not affiliated with, endorsed by, or maintained by the upstream project or its trademark holders.

The MIT license covers the source code only. Names, wordmarks, logos, and application icons are covered by [TRADEMARK.md](./TRADEMARK.md); a redistributed fork must use its own branding and say clearly that it is unofficial.
