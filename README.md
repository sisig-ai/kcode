<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/brand/lockup-light.svg" />
    <img src="./assets/brand/lockup-light.svg" height="56" alt="KCode" />
  </picture>
</p>

<h1 align="center">Your Agentic Operating System.</h1>

<p align="center">
  A centralized control plane for autonomous coding agents, across every machine you work on.<br />
  Maestro coordinates your agents. Suites hold long-running goals. A cited wiki, memories, and Artifacts keep what they learn.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-3D6BFF?style=flat-square&labelColor=060911" alt="License: MIT" /></a>
  <a href="./docs/kcode/telemetry-removal.md"><img src="https://img.shields.io/badge/telemetry-zero-3D6BFF?style=flat-square&labelColor=060911" alt="Telemetry: zero" /></a>
  <a href="#clients"><img src="https://img.shields.io/badge/clients-desktop%20%C2%B7%20web%20%C2%B7%20mobile-3D6BFF?style=flat-square&labelColor=060911" alt="Clients: desktop, web, and mobile" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#capabilities">Capabilities</a> ·
  <a href="./docs/user/README.md">User guide</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/readme/hero-light.webp" />
    <img src="./.github/readme/hero-light.webp" width="100%" alt="KCode with Suites and projects in the sidebar, a finished coding thread, and its diff" />
  </picture>
</p>

## How it works

Each machine that holds your code runs a KCode server. The server drives the agents installed there, using the subscriptions you already have. Link the servers together, and you can direct work on all of them from one place.

```mermaid
flowchart LR
  clients["Desktop · Web · Mobile"] --> home
  subgraph home["Your KCode server"]
    maestro["Maestro"] --> suites["Suites"]
    suites <--> knowledge["Wiki · Memories · Artifacts"]
  end
  home --> local["Agents on this machine"]
  home <--> linked["Linked KCode servers"]
  linked --> remote["Agents on other machines"]
```

## Capabilities

### Clients

| Client      | What it gives you                                                                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Desktop** | A macOS, Windows, and Linux app with the server built in.                                                                                                                                                            |
| **Web**     | The same workspace, served by your own server on port `3773`. The browser needs a route to that one server, which [proxies your linked machines](./docs/user/remote-access.md#open-the-web-app-from-another-device). |
| **Mobile**  | A native app for iPhone, iPad, and Android with threads, Maestro, Suites, and project knowledge. The Kanban board and Suite wiki are on desktop and web.                                                             |

Connect over your local network, Tailscale, or SSH. See [remote access](./docs/user/remote-access.md).

### Maestro and Suites

**Maestro** is the coordinator for everything you run. It starts, steers, and reads threads across projects and linked machines, and it remembers how you like to work. It delegates code work instead of doing it, so code changes arrive through threads you can inspect.

**[Suites](./docs/user/suites.md)** are for goals that outlast one conversation. Each Suite has a coordinator agent, member threads, and its own shared record.

- **Commitments** track what the Suite promised and the rule that says when it is done. The Suite agent closes one only with evidence.
- **Kanban** gives each piece of work a card with a permanent key, such as `PK-001`. **Nudge** sends a card to the Suite agent to move it along.
- **Background checks** wake the agent only when something needs attention, within a daily limit and your quiet hours. A background check cannot approve, merge, or push.
- **[Transplant](./docs/user/suite-transplant.md)** moves a Suite to another linked machine with its memory, Artifacts, and history.

### Knowledge

What one agent learns is available to the next. Every Suite has its own knowledge, and so can every [project](./docs/user/project-knowledge.md).

| Layer         | What it does                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **LLM Wiki**  | Compiles memories, Artifacts, and finished work into linked pages. Each sentence cites the exact words it came from.                       |
| **Memories**  | Short facts and decisions, each marked with who stands behind it. Agents can propose a change to your decisions but cannot overwrite them. |
| **Artifacts** | Shared Markdown documents with a revision for every save.                                                                                  |
| **Search**    | Finds all of it by meaning as well as by keyword, using an embedding model that runs on your machine.                                      |
| **Snapshots** | Pack a project's memory, Artifacts, and wiki into one JSON file, then import it on another machine.                                        |

The [wiki](./docs/user/suite-wiki.md) is off until you turn it on. It reads only new and changed sources and composes pages in parallel, and it can compile and apply itself every day. Pages that would change your recorded decisions or mix them with other sources, or whose sources disagree, wait for your review. You can undo a run.

### Agents

Run different agents side by side, switch models in the middle of a thread, or let one agent [delegate](./docs/user/subagents.md) to several others at once. A delegate can work in its own Git worktree or on a linked machine.

[Claude Code](./docs/user/providers-claude.md) · [Codex](./docs/user/providers-codex.md) · [Antigravity (Gemini)](./docs/user/providers-antigravity.md) · [OpenCode](./docs/user/providers-opencode.md) · [Pi](./docs/user/providers-pi.md) · [Grok Build](./docs/user/providers-grok.md) · [Kiro](./docs/user/providers-kiro.md) · [Muse Code](./docs/user/providers-muse.md) · [fx](./docs/user/providers-fx.md) · [OpenAI/Anthropic Compatible](./docs/user/providers-direct-api.md) · any [ACP](./docs/user/providers-acp.md) agent

KCode does not resell tokens. You sign in to each agent with your own account.

### Local first, zero telemetry

Threads, Suites, and knowledge live in SQLite databases on your machines, under `~/.kcode`. KCode has no analytics client and no telemetry export. Code and prompts go from your machine to the agent provider you chose. The [removal inventory](./docs/kcode/telemetry-removal.md) lists what was removed, what stays local, and which outside services KCode can still contact.

## Quick start

KCode is built from source; there are no published installers, packages, or store builds. You need Git and [Vite+](https://viteplus.dev/guide/), which provides the pinned Node version.

```bash
git clone https://github.com/sisig-ai/kcode.git
cd kcode
vp i
vp run dev
```

Open the pairing URL that the dev runner prints. You also need one signed-in agent on that machine, for example `claude auth login` or `codex login`. [Provider setup](./docs/user/install.md#providers) covers the rest.

### Desktop

Desktop builds also need a Rust toolchain. They are unsigned and land in `release/`.

```bash
vp run dist:desktop:dmg    # macOS
vp run dist:desktop:win    # Windows
vp run dist:desktop:linux  # Linux x64
```

### Web

Build the server and web app, then start them on port `3773`:

```bash
vp run build:desktop
vp run start
```

### Mobile

Build the iOS and Android apps from [`apps/mobile`](./apps/mobile/README.md), then pair the app with your server.

The [build and deploy runbook](./docs/kcode/build-and-deploy.md) covers platform prerequisites and remote Linux hosts.

## Development

```bash
vp run dev:desktop       # Electron app with hot reload
vp test run <files>      # focused tests
vp run check:changed     # format, lint, types, and nearby tests for your branch
```

Start with the [development runbook](./docs/operations/00_development.md) and the [architecture overview](./docs/internals/01_architecture.md). Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you open a pull request: bug fixes are welcome, new features are not. [All documentation](./docs/README.md) is in this repository.

## License

The source code is available under the [MIT License](./LICENSE). Names, logos, and icons are covered by the [trademark policy](./TRADEMARK.md).

## Acknowledgments

KCode began as a fork of [T3 Code](https://github.com/pingdotgg/t3code) and still merges its stable releases. Thank you to its maintainers and contributors. KCode is an independent project and is not affiliated with or endorsed by them.

It also builds on [Effect](https://effect.website), [Electron](https://www.electronjs.org), [React](https://react.dev), [Expo](https://expo.dev), [Vite+](https://viteplus.dev), and many other open source projects. Their notices are [in the app](./docs/user/open-source-licenses.md).
