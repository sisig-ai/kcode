# Suites

A Suite is a goal with an agent that keeps pushing it: one coordinator chat (the **Suite agent**), the threads it starts or takes in, a memory of its own, and shared **Artifacts** (markdown documents). Use one when work runs across several threads and days and you want one place that holds the plan and the state.

Suites belong to one environment. They are available on web and desktop.

## Create a Suite

Click **+** in the **Suites** header of the sidebar. Give the Suite a title and a goal. The goal is what the Suite agent works toward, so write it the way you would brief a person.

The new Suite opens in its own view with the Suite agent chat. It sits in the sidebar as one row; expand the row to see the Suite's threads.

## Talk to the Suite agent

The Suite agent cannot edit files or run commands. It works the way you would delegate: it starts a thread in a project with a complete brief, steers a thread that is already running, and reads what those threads report. Ask in plain language ("fix the invoice dates in `acme/app`", "how is the release checklist going?") and it answers with what is done, what is running and what it needs.

Threads the Suite agent starts join the Suite by themselves, and they stay ordinary threads: open one from the sidebar or from the Suite's **Threads** tab and talk to it directly.

## Take an existing thread in

Ask the Suite agent and name the thread ("take thread `<id>` into this suite"; you can paste the thread's link). To take one out, use **Remove from suite** in the Suite's **Threads** tab or ask the agent. Removing a thread never archives it or changes its history.

## Artifacts and memory

Artifacts are the Suite's shared record: markdown documents every thread in the Suite can read and write, and you can read and edit in the **Artifacts** tab. Ask the agent to keep the plan there instead of repeating it in chat.

Every save is a revision. If two threads edit one Artifact at the same time the second save is refused instead of silently overwriting, so agents merge rather than lose text.

The **Memories** tab shows the short facts the Suite's threads saved about this Suite, the Suite agent's included. You can forget one, and every thread stops using it.

## Archive a Suite

Archive from the Suite's ⋯ menu or by right-clicking its sidebar row. Archiving hides the Suite and its threads from the sidebar without archiving the threads themselves, so nothing is lost.

Turn on **Show archived suites** (the ⋯ menu in the Suites header, or **Settings → Suites**) to find an archived Suite again and unarchive it.

## Models

**Settings → Suites** sets the default model for Suite agents and the default model for the threads they start. Leave either unset to inherit the normal defaults; a model named in a request still wins. To change one Suite agent's model or effort, use the picker in the Suite chat's composer; the change applies from its next turn.

## Limits

- One Suite agent chat per Suite. Long-running work relies on memory and Artifacts rather than a longer conversation.
- A Suite's threads can run on [linked machines](./remote-access.md#link-another-environment). Their Artifacts are mirrored there, so an edit on a linked machine reaches the Suite within seconds, and two edits of one Artifact at the same moment can leave a `(conflict)` copy. Threads on a linked machine share the Suite's Artifacts and memory; changes made while the Suite's machine is away arrive when it returns.
- Mobile has no Suite view yet: Suite threads appear as ordinary threads, and Suite agent chats stay hidden.
