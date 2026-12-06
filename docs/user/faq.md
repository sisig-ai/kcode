# FAQ

## Is KCode a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. KCode drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://kcode.gg/blog/post/what-is-a-harness))

## Why use KCode instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `kcode up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use KCode with my Claude Code subscription?

Yes.

## How much does KCode cost?

Nothing. You pay your own model/agent providers. KCode Connect is free for up to 3 connected host machines per account (phones and browsers don't count). You can also self-host or use LAN/Tailscale.

## Can I fork or redistribute KCode?

Yes, for the source code. The [MIT License](https://github.com/kcode/kcode/blob/main/LICENSE) covers source code only—not KCode's trademarks, name, wordmark, logos, or icons. Any public fork or build must use its own branding and clearly state that it is unofficial and not affiliated with KCode Tools, Inc. See [TRADEMARK.md](https://github.com/kcode/kcode/blob/main/TRADEMARK.md).

## Can I connect more than 3 machines with KCode Connect?

Yes. Link a paid KCode Chat account from your account menu → **KCode Chat → Link KCode Chat**: KCode Chat Pro raises the limit to 10 machines, and Premier raises it to 100. See [More machines with KCode Chat](./remote-access.md#more-machines-with-kcode-chat).

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in KCode drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update KCode](./updating.md) on the machine running your agents.

## How do I use KCode remotely?

Your agents run wherever the KCode server runs (desktop, server, or VPS). Run `kcode up` on that machine and connect via KCode Connect, LAN, Tailscale, or [app.kcode.local](https://app.kcode.local). See [Remote access](./remote-access.md).

## How do I use KCode on my phone?

Install the [iOS](https://apps.apple.com/us/app/kcode-remote-claude-more/id6787819824) or [Android](https://play.google.com/store/apps/details?id=com.kcode.kcode) app and connect it to your computer with KCode Connect or a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Why does KCode Connect keep disconnecting?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. See [KCode Connect troubleshooting](./kcode-connect-troubleshooting.md). Tailscale also works great as a direct fallback.

## Will I get banned for using my subscription?

No. KCode stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

KCode intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), KCode can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does KCode support local models?

No. KCode focuses on frontier coding agents.

## Does my code go to KCode servers?

No. Code and prompts go directly from your machine to your chosen provider. With KCode Connect, traffic travels over a Cloudflare tunnel (`cloudflared` on your machine); KCode's relay coordinates the link without proxying your HTTP/WebSocket sessions.

KCode sends basic product usage events (provider, model, token totals—no prompts or file contents). Disable with `KCODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1`. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `kcode` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
