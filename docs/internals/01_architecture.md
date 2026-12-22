# Architecture

KCode keeps execution in the environment that owns the workspace. Web, desktop, and mobile
clients control it over authenticated RPC. A remote client must never substitute its own filesystem,
provider credentials, or machine state for the environment's. The desktop app bundles a server,
but its renderer follows the same boundary.

## Ownership boundaries

- **Server (`apps/server`).** Owns provider processes, terminals, Git, checkpoints, durable state,
  and project files.
- **Client runtime (`packages/client-runtime`).** Owns shared connection management and domain
  state across web, desktop, and mobile so reconnect and multi-environment behavior do not diverge.
  Clients supply platform services and UI. See [connection runtime](./09_connection-runtime.md) and
  [remote environments](./05_remote.md).
- **Contracts (`packages/contracts`).** The typed wire boundary between independently versioned
  clients and servers. Subscriptions send only the state a client needs. Authentication of a socket
  does not authorize every method on it; see [environment auth](./04_environment-auth.md).
- **Providers (`packages/provider-*`).** Provider-specific protocols and quirks stay behind an
  adapter. Orchestration and clients read capabilities, never provider names. See
  [providers](./03_providers.md).

## Settings ownership

Client preferences live in the current client; environment defaults and project overrides live on
their owning server. An unavailable settings target must never fall back to another environment.
**All environments** is an explicit bulk edit of currently connected servers, not a durable global
default or sync promise.

## Durable intent and side effects

Orchestration state is decided as events, and persisted projections are the source of truth once
applied. The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events without doing I/O.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts, and outbox effects in one database transaction, then notifies
subscribers.

The [effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) runs side effects after
commit and feeds results back as commands. A command acknowledgement therefore means intent
committed, not that provider, checkpoint, or follow-up work finished. Never put external I/O in
command decisions or the database transaction. Effects tied to a lost provider process are retired
on recovery rather than replayed. Effects run in separate worker lanes by kind so a hung provider
call cannot hold up a Stop or cleanup, but one thread's effects still run in order across lanes.

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

## Turn completion and checkpoints

A provider turn ending and follow-up work settling (checkpoints, diffs, PR sync) are separate
milestones. Late finalization must not keep the client showing provider work as active or extend
recorded provider duration.

A run is `completed` when its provider turn ends; the turn-end checkpoint is captured afterwards as
an outbox effect, ordered behind the thread's earlier effects. Until that capture commits, readers treat the missing
checkpoint as pending, and command decisions still see the run as `waiting`, so steers, queued
turns, rollback and restore line up behind the capture.

Checkpoints use hidden Git refs so workspace snapshots never add commits to the user's branch.
Reverting a checkpoint must coordinate workspace state with the provider conversation: if the
provider cannot roll back its conversation, reject the revert before touching the filesystem.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

## Suites

A Suite is a goal plus one coordinator chat (the Suite agent), its member threads, per-Suite memory,
and shared markdown Artifacts; Maestro has the same shape without a goal. The
[suite service](../../apps/server/src/suite/SuiteService.ts) keeps Suite state in its own SQLite
tables instead of the orchestration event log: Suites need no replay, the log pipeline is the most
delicate part of the server, and clients want one small snapshot stream rather than a second event
consumer.

Every Suite agent chat lives in the one reserved project `suites`, so the role comes from the project
id exactly as Maestro's does. `isCoordinatorProjectId` is the test for coordinator behaviour; rules
that mean Maestro specifically stay Maestro-only.

Artifact and memory tools resolve the Suite from the calling thread on the server, never from input;
`EnabledWhen` only decides which tools a client is told about, never authority.

A thread's report owner is derived from the sender of the message that started the current turn and
never stored, so a steer changes the owner with no bookkeeping. A Suite agent reports only to
Maestro.

A link is one-way, so a member on a linked machine cannot call the Suite's server. It keeps a mirror
that the Suite's server syncs ([SuiteMirror.ts](../../apps/server/src/suite/SuiteMirror.ts),
[SuiteRemoteSync.ts](../../apps/server/src/suite/SuiteRemoteSync.ts)): the mirror holds the Suite's
goal, its Artifacts and its memory, so those tools keep working there while the Suite's own machine is
asleep. A mirror edit reaches the Suite at the next sync; simultaneous edits can leave a conflict copy
for an Artifact, while memory resolves by write time, the later write winning, with two exceptions the
home enforces: a member's change to an `owner` entry is kept as a `<key>-proposal` entry, and a write
older than a forget's tombstone is refused, so a late sync cannot bring a forgotten fact back.
Memory
history and commitments stay on the Suite's machine and are never mirrored; a member gets the parts it
needs inside the `<suite_briefing>` the Suite agent's message carries. A linked machine with no memory
copy, because its Suite's machine is older or has not connected yet, refuses the memory tools rather
than answering from nothing.

Background autonomy adds a second way into a Suite chat. Its constraints are the ones a maintainer gets
wrong: the sweep decides from SQLite alone and spends no model call unless it dispatches a wake; wakes
coalesce per condition key in `suite_wake_conditions`, so a condition wakes once, a restart cannot repeat
it, and downtime produces at most one catch-up wake; a background turn's result is the run's structured
output, submitted through `kcode_submit_output` and never parsed from reply text; the authority gate in
[McpToolAccess.routed](../../apps/server/src/mcp/McpToolAccess.ts) also matches a linked call's sender
role, because a remote call carries no local thread scope. The autonomy tables are home-only and never
synced to linked machines.

## Desktop process isolation

Native modules never load on the Electron main process startup path. Native capabilities that can
crash or stall (such as accessibility or window-capture helpers) run in isolated child processes or
workers with deadlines, never as top-level imports in main.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
