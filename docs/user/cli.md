# CLI reference (`kcode`)

The `kcode` command runs and manages KCode servers, background services, remote access, threads, workflows, and diagnostics. Run `kcode --help` or `kcode <command> --help` for full flags.

See [Install KCode](./install.md#command-line) for installation (`curl -fsSL https://kcode.local/install.sh | sh`, `irm https://kcode.local/install.ps1 | iex`, or `npx kcode@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `kcode [path]` / `kcode start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `kcode serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `kcode app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `kcode up`                  | Interactive setup for remote access (KCode Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `kcode connect`             | Manage KCode Connect (`kcode connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `kcode status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `kcode pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kcode service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `kcode update [version]` | Update `kcode` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `kcode install`          | Install this version as the `kcode` command. To install the background service, run `kcode service install`.                                              |
| `kcode uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.kcode/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kcode thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-kcode-thread). |
| `kcode project`  | Manage projects on the host (e.g. `kcode project add <path> --track <folder>`).                                                                                                                                               |
| `kcode workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kcode environment` | Name this environment on every device (`kcode environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `kcode auth`        | Manage pairing codes, sessions, and KCode Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `kcode theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `kcode policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                             |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `kcode doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `kcode browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `kcode browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `kcode trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `kcode triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the KCode triage playbook.                    |
| `kcode feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
