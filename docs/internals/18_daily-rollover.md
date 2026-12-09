# Daily rollover

Daily rollover writes one checkpoint per local day for each coordinator chat: a Suite agent chat or a Maestro conversation. [DailyRollover.ts](../../apps/server/src/rollover/DailyRollover.ts) runs the pass on the scheduler, [RolloverStore.ts](../../apps/server/src/rollover/RolloverStore.ts) owns the `coordinator_rollovers` row, and [ProviderTurnStartService.ts](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts) consumes a ready row at turn start. The setting ships off, and idle compaction and web compact-on-return skip coordinator chats while it is on.

## A checkpoint replaces the native session, not the context boundary

A consumed row does not set `freshContext`. It forces the existing recovery branch: the server starts a replacement native session, prepends the rendered checkpoint to the recovery handoff summary, limits that summary to runs at or after `coveredFromOrdinal`, and titles the handoff item "New day". `contextBoundaryOrdinal` does not move, so earlier runs stay in scope for later handoffs and `kcode_thread_read`, and the transcript stays readable.

The `/clear` path is the wrong tool. [Orchestrator.ts](../../apps/server/src/orchestration-v2/Orchestrator.ts) refuses a fresh context while a merge-back or fork transfer is pending, and [ProviderTurnStartService.ts](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts) retires undelivered side-chat handoffs as `superseded` when an unscheduled fresh-context run starts. The rollover path leaves the ready row in place while a transfer or background work is still pending, and a later eligible turn consumes it.

The handoff item carries `rollover: { localDate }`, which is how clients draw the "New day · context refreshed" divider; older clients strip the unknown field. A `/clear` marks a ready row `stale` with reason `cleared` instead of consuming it.

## Generation runs off the chat

The pass writes no events, turn items, runs, or messages. A `generating` row exists in the table only, so the sidebar does not move and an open client has nothing to race. The model call happens between the claim and the commit.

The commit is one transaction inside `controlPlane.withGate(scopeId, "shared")`. It re-reads the runs and turns the row into `failed` with reason `new_run` when `newestStartedOrdinal` no longer equals the claimed `coveredTo`. The discard counts as an attempt, so repeated new runs stop at `MAX_ROLLOVER_ATTEMPTS` for that local day. A turn that arrives during generation owns the next handoff, so the stale checkpoint is discarded instead of delivered late.

A consumed row needs the covered range to end at the run before this one. Slash commands, manual, restart, and usage-limit continuations, scheduled task messages, Suite background checks (`outputSchema`), and idle compaction never consume it; the checkpoint waits for an ordinary user or member turn.

## The ledger is append-only

Previous items carry forward byte-identical; only `status` and `resolution` change, and only from an `itemUpdates` entry the server accepts. New items receive a server id, the source message, and `firstSeen`. Rendered lines lead with the quote and follow with the gloss. `renderHandoffText` renders open items by priority within 80 items and 12,000 characters, with a `(+N older items in ledger)` footer when items are omitted.

Validation in [checkpoint.ts](../../apps/server/src/rollover/checkpoint.ts): a quote must be a whitespace-normalized substring of a message in this digest, and `decision_uncaptured` or `preference_hint` need an owner message or the kind becomes `nuance`. Every owner message must be accounted for exactly once, and a `captured` disposition needs a ref.

The rule is strict because each refresh collapses the previous day's context into the checkpoint. Rewriting old items compounds summarization loss, so a decision drifts or a preference inverts and no later day can tell. The quote is the part the server can check against a real message, so the model writes a gloss around evidence instead of retelling the item.

## Lease fencing

A Suite scope must pass `assertWritable`, hold an `active` lease, and still match the epoch recorded at claim when the commit runs. Both checks are needed: `seal` changes state to `sealed` and keeps the row and its epoch, and a takeover raises the epoch. Checking state alone misses a move, and checking epoch alone misses a seal. The commit re-checks both inside the shared gate, so a move that starts during generation cannot store a checkpoint on an environment that no longer owns the Suite. Maestro has no lease; it records epoch 0.

## Muse never consumes

Muse returns its loaded session when asked for a fresh one, and the replacement guard turns that into a failed start. The consumer therefore rejects `driver === "muse"` before it forces recovery, and the turn runs as an ordinary turn. A Muse chat keeps its native session.

## Generation reuses generateAdvice

The checkpoint call reuses `TextGeneration.generateAdvice`, a tool-free operation that fails closed, rather than adding a provider operation. The model is `dailyRollover.modelSelection`, or the latest completed run's model when unset, with no fallback chain. A kiro or fx chat without an explicit selection is skipped with `no_model`, because those drivers run an implicit model that cannot be named safely. An invalid reply gets one retry that names the rejected part.

## Memory consolidation

[MemoryConsolidation.ts](../../apps/server/src/consolidation/MemoryConsolidation.ts) runs beside the rollover for one scope. The model proposes one JSON plan and calls no memory or Artifact tool. The server verifies each operation against the snapshot the plan was made from, then applies the accepted lossless set in `auto` mode. A Suite apply is one transaction in `SuiteService.applyConsolidation`. `shadow`, the default, stores the verified plan and its proposals and writes no memory.

In `auto`, unattended runs apply only on non-owner memory: archiving an entry, dropping an exact duplicate, or retiring an entry that points at a deleted or archived thread. Every merge, every rewrite, and every change to owner memory is a proposal. Owner memory is `origin: owner` in a Suite, or a `preference` in Maestro. A rewrite or merge writes new text, so no check on the proposed text can make it safe to apply without a person seeing the before and after.

Every removed or replaced entry is archived verbatim before the change, and the run snapshot keeps the pre-run entries for undo. A consolidation removal does not flag commitments that rely on the key. A tombstone written by consolidation carries the consumed entry's `updatedAt` as `forgotten_at`, not the time of the removal, so a member write made after that version and synced later still lands. `memory_archive` rows are immutable except a human forget of the key, which erases them. The server-owned `memory-archive` Artifact is the only Artifact consolidation writes. It never writes `decisions-log` or `status-log`.

Maestro has no Suite transaction. [MaestroConsolidation.ts](../../apps/server/src/consolidation/MaestroConsolidation.ts) archives in SQLite, then rewrites the memory file in one atomic write. A crash can leave the run `applying`; at boot the run is settled by comparing the file hash with the hashes recorded before and after the write. The lease epoch recorded when a Suite run is planned must still match, with the lease still active, when consolidation applies, as it must for a rollover commit.

## Snapshots

`coordinator_rollovers` is listed in `SNAPSHOT_TABLES` with scope `thread` in [SuiteSnapshot.ts](../../apps/server/src/controlPlane/SuiteSnapshot.ts), so ready and applied rows travel with a Suite transplant.
