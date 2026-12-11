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

A thread whose Suite is homed on a linked machine is refused by the Kanban tools: the board is not mirrored yet. The planned mirror keeps three rules the current schema already supports:

- Only the machine holding the Suite lease mints keys.
- Card and comment ids are UUIDs the writer may choose, and replaying a create, comment or link returns the stored row. A queued write from a mirror can be retried safely.
- Comments are append-only; card updates are last writer wins in the order the home machine receives them.
