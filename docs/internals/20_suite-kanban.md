# Suite Kanban

Each Suite has one board of cards in four fixed lanes. This page records the decisions that span the server, the MCP tools, the Wiki and Suite moves. The code is in [apps/server/src/kanban](../../apps/server/src/kanban).

## Card keys

- A Suite's `kanban_prefix` is derived once from its title ([suiteKanban.ts](../../packages/shared/src/suiteKanban.ts)) and never changes. A rename keeps it, so `PK-001` in a Wiki citation or a chat stays valid.
- Prefixes are unique among the Suites on a machine at the moment one is assigned. There is no unique index on purpose: a Suite moved in from another machine keeps its prefix even when a local Suite already has it, because rewriting keys would break every reference made on the source machine. Keys are only unique per Suite, so every cross-Suite caller (Maestro, outside clients) names the Suite, and Maestro's all-Suites list tags each card with its Suite.
- `kanban_next_seq` is incremented in the same transaction as the card insert and never goes back. Cards are archived, never deleted, so a key is never reused.
- A Suite row can arrive with an empty prefix (a snapshot from a server older than migration 151). Import and card creation repair it.

## Change stamp

`Suite.kanban.stamp` is `prefix:kanban_revision`. Every Kanban write bumps `kanban_revision` inside its transaction, including the link cleanup when an Artifact is deleted. Clients refetch the board when the stamp changes. Do not derive the stamp from `updated_at`: two writes in one millisecond would not change it. A new write path must go through `SuiteKanban`'s write wrapper or bump the revision itself.

`SuitesSnapshot` carries only the prefix, the stamp and lane counts. Cards and comments load by RPC.

## Artifact links

Artifacts have no id and cannot be renamed, so a link is `(suite_id, card_id, artifact_name)`. Deleting an Artifact deletes its links in the same transaction; a later Artifact with the same name is not linked.

## Wiki source

Only done, non-archived cards are Wiki sources. See [19_suite-wiki.md](./19_suite-wiki.md).

## Linked machines

A member thread on a linked machine uses the same five tools against a copy of the board and a write outbox. Both ride `kcode_suite_sync`, the call the Suite's home makes to each linked machine ([kanbanRemote.ts](../../apps/server/src/kanban/kanbanRemote.ts) at home, [KanbanMirror.ts](../../apps/server/src/kanban/KanbanMirror.ts) on the linked machine).

- **Only the home mints keys.** The linked machine queues a write under client UUIDs and waits about two seconds for the home's answer. In time, the caller gets the canonical card with its key. Otherwise it gets `pending: true` and no key, and reads the card by its id until the home has saved it. Nothing on a linked machine may format a key.
- **The home trusts nothing in a queued write.** The Suite is the sync loop's own, never a field of the write. For every write the home checks again that the thread is a member of that Suite from that environment, stores it as `member`, and the service checks the lease. Maestro's all-Suites access reads only Suites stored on its own machine.
- **Writes are answered once.** The home records each applied op id (`suite_kanban_applied_ops`) and answers a re-delivered one from that record, so a lost answer cannot replay an update over a newer write. The record and the write commit in one transaction; the service's own transaction nests inside it as a savepoint. A machine that does not hold the lease answers nothing and records nothing, because its copy of the members may be stale.
- **Order is per Suite and a refusal never blocks it.** Writes drain oldest first. A refusal that will not change (no such card, no such Artifact, not a member) is answered as failed and the next write runs. A failure that may pass (lease moved, store error) stops the batch unanswered, so the same writes come back in the same order. A link to an Artifact the linked machine has not handed over yet waits, with everything queued after it, until the home has acknowledged that Artifact.
- **A Kanban failure never fails the call.** Artifacts, memory and the Wiki share `kcode_suite_sync`, so both sides log a Kanban error and leave Kanban out of that call.
- **The copy is replaced whole when `kanban_revision` differs**, and a snapshot older than the stored revision is ignored. Never compare timestamps. The snapshot is bounded like the Wiki copy: newest cards first, the rest counted as omitted.
- **Every new argument is gated on the other side's answer**, because an older build's `/mcp` rejects an argument it does not know. The home sends `kanban` only to a machine that answered `kanbanRevision`, and asks again after any failed call. The linked machine queues writes only while its home has sent `kanban`; against an older home the tools refuse instead of queueing. A held call without `kanban` marks the home as older, since a newer home's probe never holds.
- **Rows belong to one link session.** The copy and the outbox are keyed by home, Suite and link session, like the Artifact and memory copies, and stay out of `SNAPSHOT_TABLES`. A re-created link never sees or replays an older link's rows, and a Suite with no member threads left on the machine drops its copy and its queue.
