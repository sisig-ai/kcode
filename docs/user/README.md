---
# Publishes this page at kcode.local/docs.
slug: index
---

# KCode User Guide

Welcome to KCode. This guide explains how KCode works, what you need before starting, what to expect, and where to find documentation for every feature.

## How KCode works

KCode is your Agentic Operating System: a centralized, multi-machine control plane for autonomous coding agents. It drives the agents already installed on your computer (or server) and brings them together on **desktop**, **web** (`app.kcode.local` or local), and **mobile** (iOS and Android).

![Desktop, web, and phone clients connect to the KCode server on your host, which drives the coding agents installed there; agents talk directly to your provider](./images/how-it-works.svg)

### Core concepts

- **Host (Environment) vs. Clients**: A KCode **server** runs on the machine that holds your code and provider CLIs (your laptop, desktop, workstation, or VPS). Your desktop app, browser, and phone are **clients** connected to one or more environments.
- **KCode is not a harness on its own**: It drives the agent harnesses you already have—Claude Code, Codex, Grok Build, Google Antigravity, OpenCode, Kiro, Pi, Muse Code, fx, or any [ACP](./providers-acp.md) agent. You can switch providers or models mid-thread and even let one agent delegate tasks to another.
- **Projects**: A project points to a folder on an environment (a single Git repo, a [multi-repo folder](./multi-repo-projects.md), or a plain folder). You can also start scratch threads [without a project](./thread-sidebar.md#start-without-a-project).
- **Threads & Worktrees**: Each task gets its own **thread**. Run a thread in the project's main checkout, or choose **New worktree** to give it an isolated Git branch and working directory so multiple agents can work in parallel without stepping on each other.
- **Maestro**: The coordinator across all your projects and linked machines. It starts, steers, and reads threads for you, changes KCode settings including providers, and leaves code changes to them.
- **Suites**: Goals that run across several threads and days. Each [Suite](./suites.md) has its own agent, member threads, Kanban board, commitments, and a shared record of [wiki](./suite-wiki.md) pages, memories, and Artifacts.
- **Permission modes**: Control per thread whether an agent asks before acting (**Supervised**), auto-approves file edits (**Auto-accept edits**), uses provider auto-review (**Auto**), or runs without prompts (**Full access**).

## Prerequisites and expectations

- **Bring your own subscription or API keys**: KCode does not resell tokens. You need at least **one installed, authenticated provider** on the host machine before starting a thread (Codex via ChatGPT and Google Antigravity can install and sign in directly from KCode).
- **Code stays on your machine**: Your code and prompts go directly from your host machine to your chosen provider—never through KCode servers.
- **Your host must stay awake**: Your phone and `app.kcode.local` are remote controls. If the host machine sleeps or shuts down, agents pause until it wakes. Use the [background service](./background-service.md) for always-on hosts.
- **Git is optional but unlocks the best features**: Branching, isolated worktrees, turn diffs, and one-click PRs require a Git repository (and a signed-in host CLI or token for PRs/issues).
- **No local-model focus**: KCode is designed for frontier coding agents (though OpenAI-compatible local endpoints like Ollama can be used for lightweight [text generation](./text-generation.md) like thread titles).
- **Device vs. server settings**: The desktop app and the web app served by its server share theme, light/dark mode, custom themes with their CSS, sidebar sections, project order, and the sidebar's project and environment filters both ways. Other view settings, such as fonts, chat width, math rendering, tool call visibility, and screen reader announcements, go from the desktop app to that web app; a change in the browser stays in that browser until the same setting changes in the desktop app. Mobile apps keep their own settings. Keybinding preferences and saved PR views live per device; provider configs, thread rules, worktree cleanup, and scheduled tasks live on each server environment (with per-project overrides).

## Quickstart

1. **Install KCode** on the machine where your agents will run ([Install KCode](./install.md)).
2. **Set up at least one agent** via the [Welcome page](./welcome-page.md) or **Settings → Providers** (for example, `claude auth login` or `codex login`).
3. **Open or clone a project** and start a thread ([Working with threads](./thread-sidebar.md)).
4. **Optional — connect your phone or another computer**: Run `kcode up` on the host or enable **KCode Connect** in **Settings → Sharing & access** ([Remote access](./remote-access.md)).

---

## Documentation index

### Getting started

- [Install KCode](./install.md) — Desktop app, `kcode` CLI, mobile app, WSL, and provider setup.
- [Welcome page](./welcome-page.md) — First-run setup and importing existing Claude, Codex, and Pi sessions.
- [FAQ](./faq.md) — Common questions on pricing, subscriptions, privacy, limits, and troubleshooting.
- [Threads from older KCode versions](./thread-migration.md) — V1 → V2 database migration and recovery backups.

### Everyday workflow

- [Working with threads](./thread-sidebar.md) — Starting threads, scratch threads, pinning, settling, snoozing, archiving, and side chats.
- [Messages and context](./composer.md) — Composer formatting, attachments, queueing/steering, `@` threads/models, `#` PRs, `/goal`, stash, and rewind.
- [Permission modes](./permission-modes.md) — Supervised, Auto-accept edits, Auto, Full access, push-hook prompts, and provider differences.
- [Diffs and workspace files](./diffs.md) — Turn diffs, branch comparisons, commits view, file editor, and inline review comments.
- [Source control](./source-control.md) — GitHub, GitLab, Forgejo/Gitea, Bitbucket, Azure DevOps, GitCafe, Cursor Origin, Linear and Jira issues, PR review guides, stacks, and PR watching.
- [Activity log](./activity-log.md) — Inspecting tool calls, hiding work logs / Zen mode, and screen reader announcements.
- [Subagents and delegation](./subagents.md) — Parallel KCode-delegated and provider-native subagents.
- [Advisor](./advisor.md) — Let a thread's agent consult a stronger model mid-task for strategic advice.
- [Suites](./suites.md) — A goal with its own agent, member threads, shared Artifacts, memory, and archive.
- [Suite wiki](./suite-wiki.md) — Linked pages built from a Suite's memory, Artifacts, and reports, with a citation on every sentence.
- [Project knowledge](./project-knowledge.md) — Memory, Artifacts, and a compiled wiki shared by a project's threads, kept on each machine and moved between projects with a snapshot.
- [Daily refresh](./daily-refresh.md) — A daily checkpoint that starts a Suite agent or Maestro chat in a fresh session.
- [Moving a Suite to another machine](./suite-transplant.md) — Suite ownership, standby copies, transplants, and force unlock.
- [Global Skills](./global-skills.md) — Saved procedures any thread can run, managed in Settings → Customization and shared across linked machines.
- [Agent Instructions](./agent-instructions.md) — Rules every agent follows, with an option to replace your global CLAUDE.md, AGENTS.md, and GEMINI.md files.
- [Context in portable handoffs](./portable-handoffs.md) — How conversation context transfers across provider switches and forks.
- [Files in question answers](./question-attachments.md) — Attaching files and images when answering agent questions.
- [Terminal](./terminal.md) — Integrated host terminals, scrollback limits, custom shells, and fish config.

### Workspace tools & media

- [Built-in browser](./browser.md) — Preview tabs, profiles, viewports, element picker, annotations, recordings, and agent browser access.
- [Import browser sessions](./browser-import.md) — Copying cookies from Chrome, Safari, Firefox, Zen, or Helium into the desktop preview browser.
- [Use KCode as your default browser](./default-browser.md) — Opening links and HTML files in KCode on macOS.
- [Devices](./devices.md) — Live iOS Simulators, Android Emulators, physical Android devices, SSH device hosts, and Simlock pools.
- [Visual replies and MCP apps](./html-renders.md) — Inline HTML charts/diagrams/mockups and interactive MCP Apps.
- [SnapShots](./snap-shot.md) — Desktop window capture with accessibility text attached to drafts.
- [Voice input](./voice-input.md) — On-device, environment, and cloud speech-to-text dictation and transcript cleanup.
- [Prompt links](./prompt-links.md) — Shareable prefilled draft links and thread links.

### Projects, automation & customization

- [Settings and project overrides](./project-settings.md) — Scope inheritance, pinning/archiving projects, worktree cleanup, scheduled tasks, and webhooks.
- [Project configuration (`kcode.json`) and actions](./kcode-json.md) — Checked-in repo config, setup/dev/settle scripts, and schema reference.
- [Projects with several repositories](./multi-repo-projects.md) — Multi-repo folders, external folders, submodules, and custom worktree layouts.
- [Workflows](./workflows.md) — Durable multi-stage TypeScript workflows (Labs) with schedules, webhooks, and approvals.
- [Text generation models](./text-generation.md) — Fast/cheap API models for titles, commits, PR descriptions, and voice cleanup.
- [MCP servers and skills](./tools.md) — Adding MCP servers to agent sessions and hiding skills, in `settings.json`.
- [Appearance and themes](./appearance.md) — Built-in themes, custom palettes/CSS, background images, LaTeX math, and environment themes.
- [Custom frontends on desktop](./custom-frontends.md) — Hot reload a worktree or use your own build with your existing environments.
- [Keybindings](./keybindings.md) — Shortcuts, `keybindings.json` syntax, `when` conditions, and hardware keyboards.
- [Keyboard focus](./keyboard-focus.md) — Full keyboard workspace navigation (`F6`, sidebar, and settings).

### Providers

- [Codex](./providers-codex.md) — ChatGPT sign-in, CLI/shadow-home multi-account, image generation, async questions, Daybreak.
- [Claude](./providers-claude.md) — Multi-account `CLAUDE_CONFIG_DIR`, idle compaction, skills, MCP OAuth, Claude in Chrome, OpenRouter.
- [Grok Build](./providers-grok.md) — SDK sign-in, existing threads, MCP/plugins, and permissions.
- [Antigravity](./providers-antigravity.md) — Managed runtime, Google/Vertex sign-in methods, skills, and quotas.
- [OpenCode](./providers-opencode.md) — OpenCode 1.x/2.x, local vs. external servers, compaction, and approvals.
- [Kiro](./providers-kiro.md) — Kiro CLI V3, custom agents, and permissions.
- [Pi](./providers-pi.md) — Pi setup, extensions, thinking/speed tiers, and folder trust.
- [Muse Code](./providers-muse.md) — Muse CLI, `META_API_KEY`, and limitations.
- [fx](./providers-fx.md) — fx backends, effort, skills, and permissions.
- [OpenAI Compatible and Anthropic Compatible](./providers-direct-api.md) — Direct HTTPS endpoints, Fireworks Nexus, custom endpoints, and permissions.
- [ACP providers](./providers-acp.md) — ACP Registry agents and local ACP commands.

### Remote, mobile & integrations

- [Remote access](./remote-access.md) — KCode Connect, LAN/Tailscale pairing, desktop SSH, multi-route failover, load balancing, and linked environments.
- [KCode Connect troubleshooting](./kcode-connect-troubleshooting.md) — Diagnosing tunnel, port 7844, DNS, clock, and account errors.
- [Mobile notifications](./mobile-notifications.md) — Push alerts, iOS Live Activities/widgets, and Android Live Updates.
- [Home Screen widgets](./home-screen-widgets.md) — Phone widgets that agents build from your data, refreshed by scheduled tasks.
- [Guest links](./guest-links.md) — Sharing a live thread with a teammate in their browser (no account needed).
- [Outside agents](./outside-agents.md) — Connecting Claude Code, Codex, ChatGPT, or bots to KCode over MCP with OAuth or an API token, driving Maestro and Suites, plus `kcode thread` host scripting.
- [Secrets](./secrets.md) — 1Password CLI references and private in-thread agent secret cards.
- [1Password service account](./secrets-1password-service-account.md) — Headless 1Password setup with a service account token.
- [1Password Connect](./secrets-1password-connect.md) — Headless 1Password setup with a Connect server.

### Operations, monitoring & admin

- [Running KCode in the background](./background-service.md) — Background user service, `service.env`, Linux OOM protection, and `kcode doctor`.
- [Updating KCode](./updating.md) — Updating desktop, servers, providers, Stable/Nightly tracks, and restart continuation.
- [Usage and limits](./usage.md) — Token/cost tracking, custom model pricing, pooled subscription quotas, CLIProxyAPI hubs, and HTTP quota sources.
- [Maintenance, power, and diagnostics](./diagnostics.md) — Background activity profiles, keep awake, Diagnostics UI, and `kcode trace`.
- [CLI reference (`kcode`)](./cli.md) — Complete overview of `kcode` subcommands.
- [Diagnostics](./diagnostics.md) — Local crash logs, resource monitoring, and trace files.
- [Triage an issue](./triage.md) — Letting an agent investigate a KCode bug and draft an issue.
- [Managed policy](./managed-policy.md) — Machine-wide enterprise configuration via JSON, macOS profiles, and Windows GPO/registry.
- [Open source licenses](./open-source-licenses.md) — Viewing third-party license notices in the app.
