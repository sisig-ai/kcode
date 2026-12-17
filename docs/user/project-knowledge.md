# Project knowledge

Project knowledge gives a project one shared record for its threads: **memory**, **Artifacts**, and a compiled **wiki**. It is kept on each machine, so a project on another machine has its own knowledge.

## Open the Knowledge page

Turn on **Project knowledge** in **Settings → General → Knowledge**, then open the project's Knowledge page from the project in the sidebar, the chat header menu, the command palette, or **Settings → Projects**. The page has **Wiki**, **Artifacts**, and **Memory** tabs.

A project's threads share its memory and Artifacts. A thread in a Suite uses the Suite's memory, Artifacts, and wiki first, then its project's knowledge.

## Memory and Artifacts

**Memory** lists the short facts and decisions the project's threads saved, with who stands behind each entry. Your own entries are protected: a thread's change to one waits as a **Proposal** entry. **Correct** rewrites an entry as your own decision, **Undo** restores an earlier version, and **Forget** removes the entry and its history.

**Artifacts** are shared markdown documents for the project. Select one to read it, **Edit** to change it, or **New artifact** to add one. Every save is a revision; a save with an old revision is refused instead of overwriting a newer change.

## Wiki

The **Wiki** tab holds cited pages built from the project's memory and Artifacts. Turn it on there or in **Settings → Wiki**. **Synthesize now** proposes page changes for you to review, **Lint wiki** finds stale or unmatched pages, and **Undo** reverts an applied run. Nothing changes until you approve it.

Turn on **Compile daily** in the Wiki tab or in **Settings → Wiki** to build once a day. A daily run stops at review and waits for your approval; it uses model calls and counts toward the unattended limits in **Settings → Wiki**. By default the wiki uses the model of the project's newest thread. You can pin a model for all wikis in **Settings → Wiki**.

## Settings

**Settings → Wiki** lists each Suite and eligible project with a **Compile daily** switch. Project knowledge is turned on per environment in **Settings → General → Knowledge**.
