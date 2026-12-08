---
# Publishes this page at kcode.local/docs/advisor.
slug: advisor
---

# Advisor

Advisor mode lets a thread's agent consult a stronger model in the middle of a task. The agent calls the `kcode_advisor` tool with a short question or focus, the advisor reads a bounded digest of the thread transcript, and it answers with strategic guidance. The advisor runs no tools, so it never edits files, runs commands, or starts another turn.

The advice appears in the thread as an **Advisor** row. Expand the row to read it.

## When the agent uses it

The agent is instructed to consult the advisor after a brief look at the workspace, before writing code or locking in a plan, when it is stuck or an approach is not converging, and once before declaring the work done. It skips trivial one-step tasks. Each turn allows a fixed number of consultations; after that the agent finishes on its own.

## Choosing the advisor

**Auto** is the default. It uses Claude Fable 5.2 when available, checking Claude providers first and OpenCode providers second. Auto turns itself off when no usable advisor model exists, and when the thread already runs the advisor model. Running the same model twice adds cost without a second opinion.

Set the choice per thread from the Advisor control in the composer, or type `/advisor` in the composer. The menu offers:

- **Auto**: the resolved default, such as "Auto (Claude Fable 5.2)".
- **Off**: this thread never consults an advisor.
- **Any model**: a specific model and provider from your catalog.

The composer control shows the resolved state: the advisor model name, Off, Unavailable, or Same as thread model.

## Global defaults

Settings → Threads has an Advisor section for every thread on the server:

- **Default advisor** turns Advisor mode on or off for threads that use Auto.
- **Advisor model** sets the model Auto uses. Leave it on Auto (Claude Fable 5.2 when available) to follow the default.
- **Max uses** sets the per-turn consultation limit, from 1 to 20. The default is 3.

A per-thread choice overrides the global default for that thread.

## Requirements

The advisor model must belong to an enabled, installed, and signed-in provider that offers it in its model list. If the provider becomes unavailable, Auto reports Unavailable and the agent continues without advice.
