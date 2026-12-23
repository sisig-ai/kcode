# Project knowledge

Project knowledge gives a project one shared record for its threads: **memory**, **Artifacts**, and a compiled **wiki**. It is kept on each machine, so a project on another machine has its own knowledge. To copy it between projects or machines, use a [snapshot](#move-knowledge-with-a-snapshot).

## Open the Knowledge page

Turn on **Project knowledge** in **Settings → General → Knowledge**, then open the project's Knowledge page from the project in the sidebar, the chat header menu, the command palette, or **Settings → Projects**. The page has **Wiki**, **Artifacts**, and **Memory** tabs.

On your phone or tablet, open **Knowledge** from a thread's menu or from the project's page in Settings, or open **Settings → Project knowledge** to pick any project. The mobile app has the same three tabs. Project knowledge is turned on from a computer.

## Who sees what

- A thread in a project reads and writes that project's knowledge, and no other project's.
- A thread in a Suite uses the Suite's memory, Artifacts, and wiki first, then its own project's knowledge. Project knowledge there is for facts about the codebase that outlive the Suite.
- Scratch threads have no project knowledge.
- Maestro can read and write the knowledge of any project on its machine. Name the project when you ask, and it can search every project's wiki at once.

## Memory and Artifacts

**Memory** lists the short facts and decisions the project's threads saved, with who stands behind each entry. Your own entries are protected: a thread's change to one waits as a **Proposal** entry. **Correct** rewrites an entry as your own decision, **Undo** restores an earlier version, and **Forget** removes the entry and its history.

**Artifacts** are shared markdown documents for the project. Select one to read it, **Edit** to change it, or **New artifact** to add one. Every save is a revision; a save with an old revision is refused instead of overwriting a newer change.

## Wiki

The **Wiki** tab holds cited pages built from the project's memory and Artifacts. Turn it on there or in **Settings → Wiki**. **Synthesize now** proposes page changes for you to review, **Lint wiki** finds stale or unmatched pages, and **Undo** reverts an applied run. Nothing changes until you approve it, unless **Apply automatically** is on. If part of a build fails, the other pages stay ready for review; **Synthesize now** retries the missing work. On mobile you apply or reject a run as a whole.

Turn on **Compile daily** in the Wiki tab or in **Settings → Wiki** to build once a day. A daily run stops at review and waits for your approval unless **Apply automatically** is on; it uses model calls and counts toward the unattended limits in **Settings → Wiki** (24 calls a day by default, including retries). It skips the day only when nothing changed and every pending claim is already waiting for review. **Synthesize now** has no call limit. By default the wiki uses the model of the project's newest thread. You can pin a model for all wikis in **Settings → Wiki**.

Turn on **Apply automatically**, next to **Compile daily** (on mobile, in **Wiki settings**), to let a daily run apply the pages that pass every check. A change that could override one of your own memory entries, a page where sources disagree, a change you undid or rejected before, and a page with a failed check wait for your review, and the run shows as **Auto-applied** with the number of pages held. **Undo** reverts what the run applied, until a later change touches those pages. See [Apply daily runs automatically](./suite-wiki.md#apply-daily-runs-automatically) for the full rules.

## Projects on other machines

The project picker in the Knowledge page header lists the projects on every machine this device is connected to. A machine that one of yours is [linked](./remote-access.md#link-another-environment) to, but that this device has not joined, shows **Connect to** with its name. Connecting pairs this device with that machine, and its projects then appear in the picker. Knowledge always stays on the machine that has the project.

## Move knowledge with a snapshot

A snapshot is one `.json` file with a project's memory, Artifacts, and wiki. It carries no folder paths and no machine details, so it imports into any project on any machine.

- **Export snapshot**, in the Knowledge page's **⋯** menu, saves the file. On mobile it opens the share sheet.
- **Import snapshot…** reads a file, or copies straight from another connected project on the web and desktop apps. KCode checks the file first and shows what it holds next to what the project has now.

Choose how to import:

- **Merge** adds the memory entries and Artifacts the project does not have yet. Everything already there stays as it is, entries you forgot stay forgotten, and the wiki is not changed.
- **Replace** removes the project's memory, Artifacts, and wiki, then writes the snapshot's. It also takes the snapshot's wiki on/off, **Compile daily** and **Apply automatically** settings, so check them after importing.

Keep a way back before you replace. On the web and desktop apps, leave **Download a backup of this project's current knowledge first** checked: the first **Replace knowledge** saves the backup, and you choose it again to import once the file is saved. On mobile, use **Export a backup first**, then confirm the replace. Importing that backup with Replace restores the project.

A file that was damaged or edited is refused, and so is an import while a wiki run is in progress. Search catches up with imported knowledge in the background.

## Settings

**Settings → Wiki** lists each Suite and eligible project with its **Compile daily** and **Apply automatically** switches. Project knowledge is turned on per environment in **Settings → General → Knowledge**.
