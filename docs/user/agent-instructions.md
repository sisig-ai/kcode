# Agent Instructions

Agent Instructions are the rules you want every agent to follow: how to reply, what to check before finishing, the words you never want to see. KCode gives them to every agent it starts, on every provider.

Open **Settings → Customization** and write them under **Agent Instructions**. The mobile app has the same field under **Settings → Customization**.

## Replace your global instruction files

KCode normally leaves your own global instruction files alone. Turn on **Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers** when you want Agent Instructions to stand in for them instead:

- **On**: agents ignore their own global file, such as `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`, and use your Agent Instructions instead.
- **Off**: agents get both, and your Agent Instructions come after their own file.

Instruction files in your projects, such as a `CLAUDE.md` or `AGENTS.md` in the repository, always apply. The switch only affects the global file in your home folder.

| Provider                                                                       | When "Replace" is on                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude                                                                         | Skips `~/.claude/CLAUDE.md` and `~/.claude/rules/`. Project `CLAUDE.md`, your settings, sign-in and MCP keep working. If you pass Claude a settings file path in its launch arguments, KCode cannot add the skip, and the global file still loads.                                                                                                                                    |
| Codex, OpenCode, Pi, Grok Build, Antigravity, Muse, Kiro, fx, other ACP agents | These tools have no safe switch to skip only the global file. KCode tells the agent to ignore its global file and follow your Agent Instructions. The file is still loaded. Larger models follow this. Small, fast models (for example Codex's Luna models) can still follow the global file. To be sure, move the global file's content into Agent Instructions and delete the file. |

## When changes apply

A saved change applies to the next turn, or to a session that starts after it. It does not rewrite a turn already running. Claude sessions that are already running pick up the new instructions when they restart.

Instructions sync to your [linked machines](./remote-access.md) within seconds while they are online, and an offline machine catches up when it connects. Older KCode versions ignore Agent Instructions and keep working.
