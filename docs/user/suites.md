# Suites

A Suite is a goal with an agent that keeps pushing it: one coordinator chat (the **Suite agent**), the threads it starts or takes in, a memory of its own, and shared **Artifacts** (markdown documents). Use one when work runs across several threads and days and you want one place that holds the plan and the state.

Suites belong to one linked machine at a time; [move one to another machine](./suite-transplant.md) when the work should live there. They are available on web, desktop, and mobile; the mobile app has [some limits](#limits).

## Create a Suite

Click **+** in the **Suites** header of the sidebar. Give the Suite a title and a goal. The goal is what the Suite agent works toward, so write it the way you would brief a person.

The new Suite opens in its own view with the Suite agent chat. It sits in the sidebar as one row; expand the row to see the Suite's threads.

## The Suite's slug

Every Suite has a slug made from its title: "Project KCode" becomes `project-kcode`. Agents and outside clients address the Suite by this slug, so it is the name to give an [outside orchestrator](./outside-agents.md#orchestrating-maestro-and-suites). A slug another Suite already uses gets a number, such as `project-kcode-2`.

Renaming the Suite does not change its slug. To change the slug, open the Suite's edit dialog and edit **Slug**: lowercase words joined by single hyphens. The old slug keeps working, and the Suite's id always works.

A slug addresses a Suite on this environment only. A client cannot use a slug to reach a Suite on another machine.

## Talk to the Suite agent

The Suite agent cannot edit files or run commands. It works the way you would delegate: it starts a thread in a project with a complete brief, steers a thread that is already running, and reads what those threads report. Ask in plain language ("fix the invoice dates in `acme/app`", "how is the release checklist going?") and it answers with what is done, what is running and what it needs.

Threads the Suite agent starts join the Suite by themselves, and they stay ordinary threads: open one from the sidebar or from the Suite's **Threads** tab and talk to it directly.

## Take an existing thread in

Ask the Suite agent and name the thread ("take thread `<id>` into this suite"; you can paste the thread's link). To take one out, use **Remove from suite** in the Suite's **Threads** tab or ask the agent. Removing a thread never archives it or changes its history.

## Artifacts and memory

Artifacts are the Suite's shared record: markdown documents every thread in the Suite can read and write, and you can read and edit in the **Artifacts** tab. Ask the agent to keep the plan there instead of repeating it in chat.

Every save is a revision. If two threads edit one Artifact at the same time the second save is refused instead of silently overwriting, so agents merge rather than lose text.

The **Memories** tab shows the short facts the Suite's threads saved about this Suite, with who stands behind each one: **You**, the **Suite agent**, or a **Thread**. Your own decisions (and preferences the Suite agent saved for you) cannot be changed by a member thread; its change waits as a **Proposal** entry instead. **Correct** rewrites a fact as your own decision, **Undo** puts back one of its last five versions, and **Forget** removes it with its history so no thread brings it back.

## Commitments

The **Commitments** tab lists what the Suite promised to deliver and the rule that says when each is done. The Suite agent opens one each time it starts or steers a thread, and when you ask for a follow-up with a date ("follow up on Friday"). When the thread reports, the commitment waits for review; when the thread is blocked on you, it shows as **Waiting on you**. The agent closes one only with evidence that meets its done rule, so a report that says the tests still fail does not close "tests pass". You can mark one done, drop it, or reopen it yourself.

A commitment lists the decisions it was briefed with. If you correct or forget one of them, the commitment is flagged so the agent checks the work still matches.

## Working in the background

KCode's server checks every Suite on a timer and wakes the Suite agent only when there is work: a commitment past its due time, a member thread waiting on you for ten minutes, a member thread that stopped making progress, or a member pull request that changed state. A Suite with nothing to do costs no model calls.

- **Daily limit:** 12 background turns per Suite in any day, adjustable up to 48.
- **Quiet hours:** background turns do not start inside them. Anything that came due waits and goes out in one wake when they end.
- **Pause:** stops background turns until you resume. You can also turn autonomy off for that Suite entirely.
- **Stop:** while a background turn runs, the Suite header shows a small spinner with **Stop**. Stop ends only that turn; later ones still run unless you pause.
- **Background model:** a separate, usually cheaper model for background turns, from the same provider as the Suite chat. The chat goes back to its own model after each background turn. Left unset, or set to another provider, background turns use the Suite chat's model.

Autonomy is on by default, and Suites you made before this feature get it the same way on upgrade; pause it or turn it off to stop it.

A background turn ends with a record instead of a conversation: what the Suite checked, and whether it found nothing, handled something, or needs you. The whole check (its prompt, tools and reply) folds into one **Background check** line in the Suite chat, with that record on it, so you can open it later without it crowding the conversation. A check that needs you or failed is highlighted and keeps its reply in view.

### Needs you

**Needs you** lists the decisions waiting on you, one item per decision: an approval, a thread's question, a thread stuck on you, a failed run, or a background turn that wants a decision. An item leaves when its decision resolves; the ones that only ask you to decide can be dismissed. Approvals notify you at once, even in quiet hours. Failures notify you outside quiet hours, on your phone too. Everything else waits quietly in the list.

### What a Suite may decide alone

In a background check, the Suite never approves, merges, or pushes: the server refuses those calls however its memory or instructions are written, and anything that needs one waits in **Needs you**.

When you ask it in the Suite chat, it acts on your request, including merges and pushes. It can also launch threads, steer them, and answer a member thread's question inside the goal.

## Archive a Suite

Archive from the Suite's ⋯ menu or by right-clicking its sidebar row. Archiving hides the Suite and its threads from the sidebar without archiving the threads themselves, so nothing is lost.

Turn on **Show archived suites** (the ⋯ menu in the Suites header, or **Settings → Suites**) to find an archived Suite again and unarchive it.

## Models

**Settings → Suites** sets the default model for Suite agents and the default model for the threads they start. Leave either unset to inherit the normal defaults; a model named in a request still wins. To change one Suite agent's model or effort, use the picker in the Suite chat's composer; the change applies from its next turn.

## Limits

- One Suite agent chat per Suite. Long-running work relies on memory and Artifacts rather than a longer conversation.
- A Suite's threads can run on [linked machines](./remote-access.md#link-another-environment). Their Artifacts are mirrored there, so an edit on a linked machine reaches the Suite within seconds, and two edits of one Artifact at the same moment can leave a `(conflict)` copy. Threads on a linked machine share the Suite's Artifacts and memory; changes made while the Suite's machine is away arrive when it returns.
- Mobile has no Kanban board and no Suite wiki. It has Suites on Home, the Suite chat, Suite creation, and screens for Needs you, Threads, Artifacts, Memories, Commitments, and Autonomy.
