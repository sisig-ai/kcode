# Suite wiki

The Suite wiki is a set of linked pages that KCode builds from what a Suite already knows. It reads the Suite's memory, its Artifacts, its done Kanban cards, and its finished member reports, then writes pages you can review. Every sentence in a page carries a citation to the exact words it came from, so you can check the source for yourself.

The wiki is available on web and desktop only for now.

## Turn it on

The wiki is off by default for each Suite. Turn it on in the Suite's Wiki view, or in **Settings → Suites**. Each Suite has its own wiki and its own setting.

## Build or refresh it

Select **Synthesize now** to read new or changed sources. KCode proposes page edits and shows each page before and after. Approve the pages you want and reject the rest. Rejecting keeps the claims waiting, so you can approve them after a later run. If part of a build fails, the other pages stay ready for review; select **Synthesize now** again to retry the missing work.

The wiki uses the Suite chat's own model by default. A build you start yourself has no call, section, or page limit and runs until every changed section is read and every touched page is composed.

Turn on **Compile daily** in the Suite's Wiki view or in **Settings → Wiki** to compile new sources once a day; a daily run stops at review and waits for your approval unless **Apply automatically** is on. A daily run skips the day only when nothing changed and every pending claim is already waiting for review.

## Apply daily runs automatically

Turn on **Apply automatically**, next to **Compile daily**, to let a daily run apply its pages without waiting for you. It is off by default, and turning **Compile daily** off and on again turns it off. A build you start with **Synthesize now** always waits for your review.

A daily run applies a page by itself only when every check passed. A page waits for your review instead when:

- the change would put another source on a page that cites one of your decisions, or would rewrite or leave out one of your decisions,
- two sources disagree about it,
- it brings back a change you undid or rejected,
- an earlier run already left the same change for your review, or
- part of the change failed a check, such as a sentence with no citation.

The run list marks these runs **Auto-applied** and shows how many pages are held for review. Open the run to see why each page was held, then approve or reject it. A page that changed while the run was compiling is skipped, and its claims wait for the next run.

**Undo this run** reverts everything an automatic run applied, even while some of its pages still wait for review. Undo works until a later change touches one of the run's pages. A change you undo or reject is never applied automatically again; it comes back only as a page for you to review.

A plan that was already waiting when you turned the switch on stays in review. A page built only from your own decisions is applied. An automatic run cannot tell that a page disagrees with one of your decisions when the page cites none of them, so check **Standing orders** when a page looks wrong.

On a Suite shared with a linked machine, only the machine that currently runs the Suite compiles and applies.

In **Settings → Wiki**, you can choose a different model for wiki building and add style guidance for the pages. If the model you chose is off, missing, or cannot answer text requests, KCode stops and asks you to pick another model. It never silently switches to another model. You can also adjust the limits for unattended runs there, including how many model calls a Suite may make in a day (24 by default, including retries).

## Read a page

Open any citation to see the source and the quoted words. If a source changes later, **Lint wiki** flags the page and the citation that no longer matches.

Decisions you record in Suite memory are protected. A member report or an Artifact cannot remove an owner decision, even when it rewrites the same memory entry. **Standing orders** lists every owner decision verbatim.

## How agents use the wiki

The Suite agent and its threads search the wiki first and treat its pages as the record, below decisions you recorded. Maestro can search and read the wikis of all your Suites. Agents search memory and Artifacts too, one store at a time or all at once, instead of reading through lists. A thread on a linked machine reads a copy of the wiki that arrives shortly after it connects. When the wiki is off, agents search memory and Artifacts instead.

## Kanban

Each Suite has a Kanban board with To-do, In Progress, Blocked, and Done columns. Cards get keys like `PK-001` from the Suite's name, and a key never changes or gets reused. You and agents can add comments to a card and link Artifacts to it, and an Artifact can show its linked cards. Agents and Maestro can read cards and move them between columns or update them. Done cards feed the wiki, so the finished work and its comments become part of the pages. A card that moves back out of Done or is archived stops feeding the wiki.

## What it reads

- Suite memory, including entries you recorded.
- Suite Artifacts, except `memory-archive` and `(conflict)` copies.
- Done Kanban cards, with their linked Artifact names and comments.
- Finished member reports in the Suite chat.

It does not read daily refresh checkpoints, unfinished reports, or the memory archive. It never changes a source.

## Fix and undo

**Lint wiki** finds broken links, orphan pages, missing citations, changed sources, and stale pages.

**Undo** reverts one applied synthesis run. It reverts the whole run or nothing, and it refuses when a later run has changed one of those pages.
