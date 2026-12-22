# CLI reference (`kcode`)

The `kcode` command runs and manages KCode servers, background services, remote access, threads, workflows, and diagnostics. Run `kcode --help` or `kcode <command> --help` for full flags.

See [Install KCode](./install.md#command-line) for installation (`curl -fsSL https://kcode.local/install.sh | sh`, `irm https://kcode.local/install.ps1 | iex`, or `npx kcode@latest`).

## Running and connecting

| Command                        | Description                                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `kcode [path]` / `kcode start` | Start a foreground server and open the web app (optionally in a project directory).                                                 |
| `kcode serve`                  | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                        |
| `kcode app [path]`             | Open a directory as a project/thread in the running desktop app.                                                                    |
| `kcode up`                     | Interactive setup for remote access (KCode Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `kcode connect`                | Manage KCode Connect (`kcode connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                  |
| `kcode status`                 | Show how other devices can reach this host (`--json`).                                                                              |
| `kcode pair`                   | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                       |

## Background service and updates

| Command                  | Description                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kcode service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `kcode update [version]` | Update `kcode` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                 |
| `kcode install`          | Install this version as the `kcode` command. To install the background service, run `kcode service install`.                                        |
| `kcode uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.kcode/userdata` and `service.env`).                                     |

## Threads, projects, and workflows

| Command          | Description                                                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kcode thread`   | Script threads on the host (`start`, `send`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-kcode-thread). |
| `kcode maestro`  | Chat with Maestro from your terminal, on the persistent Maestro thread (`-p` for one printed reply). See [Maestro in the terminal](#maestro-in-the-terminal-kcode-maestro).                                           |
| `kcode project`  | Manage projects on the host (e.g. `kcode project add <path> --track <folder>`).                                                                                                                                       |
| `kcode workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                |

## Maestro in the terminal (`kcode maestro`)

`kcode maestro` chats with Maestro in your terminal, on the same persistent Maestro thread the app uses. Streaming answers, tool calls, approvals, questions, and secret requests render inline; your terminal scrollback keeps the conversation. Run it bare for the interactive chat, with a prompt (`kcode maestro "what shipped today?"`) to send one right away, or with `-p` to print one reply and exit:

```sh
kcode maestro -p "summarize the open threads"
echo "review this diff" | kcode maestro -p
```

Print mode exits `0` when the reply completes, `1` on failure, `2` when the run waits for an answer, and `130` when you interrupt it. Piped stdin becomes the prompt, or context after the `-p` prompt. With a `-p` or positional prompt, stdin gets 3 seconds to deliver a first byte, then the prompt runs alone with a notice on stderr (`</dev/null` skips the wait). `--verbose` prints tool and thinking detail to stderr.

By default the CLI finds the running local server and signs in as a short-lived session it revokes on exit. To talk to another server, pass `--url` and `--token` (or set `KCODE_URL` and `KCODE_TOKEN`); mint a token on that host with `kcode auth session issue --token-only`. `--model provider/model` or a bare slug picks a model, `--new` starts a fresh Maestro conversation, and `--no-color` (or `NO_COLOR`) turns colour off.

Keys: Enter sends, Shift+Enter adds a line, Up/Down moves through history or a menu, Esc interrupts a running turn, Ctrl+C clears the input (press again to exit), Ctrl+L redraws, and Ctrl+O toggles verbose detail. Approval, question, and secret prompts take over the input line until you answer. `/model` and `/advisor` open a list that starts on the current choice and marks it `(current)`; type in those lists to filter them, and press Backspace to widen the list again. Local commands such as `/status` echo back and print their output below.

Slash commands: `/help`, `/model`, `/advisor`, `/status`, `/history`, `/verbose`, `/skills`, `/kcode:<skill>`, `/clear`, `/new`, `/exit`, and `/quit`.

## Environments, auth, themes, and policy

| Command             | Description                                                                                                                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kcode environment` | Name this environment on every device (`kcode environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`).                       |
| `kcode auth`        | Manage pairing codes, sessions, and KCode Connect device approvals (`pairing create`, `permanent-code status/create/reveal/rotate/revoke`, `session list/revoke/issue`, `connect-device list/approve/revoke`). |
| `kcode theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                                            |
| `kcode policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                                                      |

## Diagnostics and maintenance

| Command               | Description                                                                                                |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `kcode doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `kcode browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `kcode browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `kcode trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `kcode triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the KCode triage playbook.                 |
| `kcode feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
