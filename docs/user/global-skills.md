# Global Skills

A Global Skill is a procedure you save once and any agent can run later: a release checklist, a review routine, how you like bugs reported. Every thread can use it, on every provider, in Suites and Maestro, and on every machine you have linked.

## Manage skills

Open **Settings → Customization**. Above Skills, [Agent Instructions](./agent-instructions.md) set the rules every agent follows. Under **Skills** you can search, create, edit, turn a skill on or off, and delete it. Each skill has:

- **Name** and **slug**. The slug is the short id agents use, such as `release-notes`: lowercase words joined by hyphens.
- **Description**: one line on what the skill does. Agents read it to choose a skill.
- **Instructions**: the procedure in Markdown. Write `$ARGUMENTS` where the input you give should go.

The list updates live, so a skill an agent saves appears without a refresh. The mobile app has the same page under **Settings → Customization**.

## Run a skill

Type `/` in the composer. Turned-on skills appear as `/kcode:<slug>`, for example `/kcode:release-notes`. You do not have to type `kcode:`: `/release`, `/release-notes`, or the first letters `/rn` find it too. Pick it, add your input after it, and send:

```
/kcode:release-notes v2.3
```

The chat shows what you typed. The agent gets the skill's instructions, with your input in place of `$ARGUMENTS`. This works with every provider. A turned-off or unknown skill stops the turn with a short error that says why.

You can also ask in plain words: "run my release notes skill for v2.3". The agent finds the skill and follows its instructions in the same thread.

Agents can also save and edit skills for you ("save this as a skill called triage-bug"). Each skill keeps a usage count and the time it was last used.

## Linked machines

Skills stay the same on every [linked machine](./remote-access.md). A change made on one machine reaches the others within seconds while they are online. A machine that was offline catches up when it connects again. A deleted skill stays deleted, even on a machine that was offline when you deleted it. Older KCode versions skip skills and keep working.
