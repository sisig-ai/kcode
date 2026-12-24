# Install KCode

KCode runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install KCode on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch KCode first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `kcode` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://kcode.local/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://kcode.local/install.ps1 | iex
```

Set `KCODE_CHANNEL=nightly` for nightly builds or `KCODE_VERSION=<ver>` to pin a version. To try once without installing, run `npx kcode@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                    |
| ----------------------------- | -------------------------------------------------------------------------- |
| Start server and open web app | `kcode` (or `kcode ./my-project`)                                          |
| Start server without browser  | `kcode serve`                                                              |
| Set up remote access          | `kcode up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `kcode service install` ([Background service](./background-service.md))    |
| Update                        | `kcode update`                                                             |
| Reclaim database space        | `kcode doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `kcode uninstall`                                                          |

If `kcode` reports a server is already running, connect with `kcode pair` or pass a separate `--base-dir`. Run `kcode --help` for all commands.

### Intel Macs

There is no standalone `kcode` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](https://github.com/kcode/kcode/blob/main/docs/operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/kcode/kcode
cd kcode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Choose your installer on the [download page](https://kcode.local/download) or install via a package manager:

| Platform                | Command                                                      |
| ----------------------- | ------------------------------------------------------------ |
| macOS                   | `brew install --cask kcode`                                  |
| Windows                 | `winget install KCode.KCode` or `scoop install extras/kcode` |
| Debian / Ubuntu         | `sudo apt install ./KCode-*.deb`                             |
| Arch Linux              | `yay -S kcode-bin` (or `yay -S kcode-nightly-bin`)           |
| Nix (flakes, Nix 2.30+) | `nix profile add github:NixOS/nixpkgs/nixos-unstable#kcode`  |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

- **Ubuntu and Debian**: Install the `.deb` package. KCode asks for your password when it installs an update.
- **Linux AppImage**: Make the file executable and run it directly (`chmod +x ./KCode-*.AppImage && ./KCode-*.AppImage`). Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage. On Ubuntu or Debian, you can also install the `.deb` and use its launcher.
- **Arch Linux**: Update AUR packages with your AUR helper (`yay -Syu`).
- **NixOS / Home Manager**: Add `pkgs.kcode` to `environment.systemPackages` or `home.packages` (`kcode-desktop` launches the app; `kcode` is included). Update via Nix rather than the in-app updater.

### The `kcode` command

The desktop app bundles `kcode` and sets it up on first launch (manage anytime under **Settings → About → kcode command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `kcode app` (or `kcode app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). KCode manages its own server runtime inside WSL automatically. With **WSL only** on, the `kcode` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

Install from the [App Store](https://apps.apple.com/us/app/kcode-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.kcode.kcode) (QR codes are also in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- Store builds work with both Stable and Nightly servers. Optional Android beta APKs are under [Android beta releases](https://github.com/kcode/kcode/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider                                     | Install and authenticate                                                                                                                | Guide                                             |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **Codex**                                    | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)                     |
| **Claude**                                   | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)                   |
| **Grok Build**                               | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)                 |
| **Antigravity**                              | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md)         |
| **OpenCode**                                 | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)               |
| **Kiro**                                     | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)                       |
| **Pi**                                       | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                           |
| **Muse Code**                                | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)                  |
| **fx**                                       | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                           |
| **OpenAI Compatible / Anthropic Compatible** | Add an endpoint and API key in **Settings → Providers → Add provider**; no CLI install is needed.                                       | [Compatible endpoints](./providers-direct-api.md) |
| **ACP Registry**                             | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                         |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during KCode's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
KCODE_CODEX_PROBE_TIMEOUT_MS=60000 KCODE_CLAUDE_PROBE_TIMEOUT_MS=60000 kcode serve
```

| Provider     | Environment variable                  |
| ------------ | ------------------------------------- |
| Codex        | `KCODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `KCODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `KCODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `KCODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `KCODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `KCODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `KCODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `KCODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `KCODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `KCODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how KCode works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating KCode](./updating.md): keep apps, servers, and providers up to date.
