# Maestro on orchestration-v2 — concrete port plan

Repo: `/Users/kix/Developer/kcode`, branch `update-v0.1.14` (merge commit `ece7d5e296`, upstream
`c0eed7328d`). Reference for the v1 implementation: `git show 491d657e4d:<path>` /
`git show b6578bbe1a:<path>`.

This document is written to be handed to implementation agents verbatim. Every claim below was
checked in the current tree; the "Appendix: verified anchors" section lists `file:line` evidence so
a reviewer can re-check quickly. Read-only research: nothing in the tree was modified except this
file.

> **Line numbers are a snapshot.** While this research ran, the worktree picked up an unrelated
> in-flight change set (telemetry/observability removal: 51 staged deletions + ~126 modified files,
> touching `contracts/rpc.ts`, `server.ts`, `ws.ts`, `mcp/McpHttpServer.ts`, settings, etc.). The
> maestro code itself was untouched, and every anchor below was verified _after_ those edits landed,
> but any further concurrent edit shifts line numbers. **Prefer the symbol and file names over the
> `:line` suffixes**; the compiler/test plan in §10 re-establishes ground truth.

---

## 0. TL;DR — the decision summary

v0.1.14 upstream **already ships a general orchestrator agent**: every in-thread agent session gets
the `orchestration` MCP capability and the full `OrchestratorToolkit` (`delegate_task`,
`kcode_thread_*`, `kcode_environment_*`, `schedule_task`, …) plus the `ProjectToolkit`, which
contains `kcode_thread_launch` — a _cross-project_ thread spawn. That kills ~80% of the fork's
bespoke `maestro_*` toolkit.

Therefore the port is:

1. **Keep** the Maestro identity (reserved `ProjectId("maestro")`, title, workspace dirname,
   runtime mode) and the get-or-create `ensureMaestro` RPC — that is what makes Maestro a _stable
   home_ rather than a normal project.
2. **Delete** `apps/server/src/mcp/toolkits/maestro/**` and all `maestro_*` contracts. Maestro uses
   `kcode_thread_launch` (spawn in any project), `kcode_project_create` (new path → project),
   `kcode_thread_read/send/wait/interrupt/list`, `kcode_project_list/read`, `kcode_thread_search`,
   `delegate_task`/`task_status`/`task_cancel`. Only if file reading is required (v1
   `maestro_read_file`), keep **one** tiny fork-local tool (see B.4).
3. **Enforce chat-only in the adapters, not in the toolkit.** Add `agentRole?: "maestro"` to
   `ProviderAdapterV2RuntimePolicy`, set it in `RuntimePolicyV2.resolve` from
   `thread.projectId === MAESTRO_PROJECT_ID`, and implement provider-specific tool restriction +
   persona from that flag (Claude `disallowedTools`, Codex read-only sandbox, OpenCode permission
   rules; ACP/Antigravity/Cursor/Muse/Pi get persona + approval-gated edits only).
4. **Re-mount the UI** (web dock + mobile sheet). The panel code survived the merge almost intact;
   the drift is small and enumerated in E/F.

Net new server code: one service (~150 lines), one contract block, two guards, one SQL predicate, one
policy field + N small adapter branches. Net deleted: ~1.4k lines of bespoke toolkit.

---

## 1. What v2 is, in one screen (so the steps make sense)

| Concern                       | v1 (pre-merge)                                            | v2 (current)                                                                                                                                                                                                                                                                        |
| ----------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project commands              | `orchestration/decider.ts` `project.create/update/delete` | `apps/server/src/orchestration-v2/ProjectCommands.ts` (`planProjectCommand`, pure) committed by `apps/server/src/project/ProjectService.ts` under project + workspace locks; receipts via `EventSink.commitProjectCommand`                                                          |
| Thread/run commands           | decider + `OrchestrationEngine`                           | one big `OrchestrationV2Command` union in `packages/contracts/src/orchestrationV2.ts`, dispatched through `apps/server/src/orchestration-v2/Orchestrator.ts` (`dispatch`) with per-case validation against the projection                                                           |
| Provider capabilities policy  | `OrchestrationEngine`                                     | `apps/server/src/orchestration-v2/CommandPolicy.ts` + `DispatchModeLimit.ts`                                                                                                                                                                                                        |
| Runtime mode / sandbox policy | per adapter ad hoc                                        | `apps/server/src/orchestration-v2/RuntimePolicy.ts` → `ProviderAdapterV2RuntimePolicy` (cwd, workspace, modes, approval/sandbox policy)                                                                                                                                             |
| MCP toolkits                  | global registry + capability sets                         | same idea, but every in-thread session gets `orchestration`/`worktree`/`pull-requests`/`issues` by default (`apps/server/src/mcp/McpSessionRegistry.ts`), and each **tool** declares its own access rule (`McpToolAccess.reads/writes/actsAsCaller/startsThreads`), not the toolkit |
| Thread search                 | `ProjectionSnapshotQuery.searchThreads`                   | `apps/server/src/orchestration-v2/ThreadSearch.ts` (SQL over `orchestration_v2_projection_threads` + trigram index)                                                                                                                                                                 |
| Provider adapters             | `provider/Layers/*Adapter.ts`                             | `apps/server/src/orchestration-v2/Adapters/*AdapterV2.ts` + `packages/provider-{acp,opencode,cursor,muse,pi,...}`                                                                                                                                                                   |
| Web state                     | zustand + hooks                                           | effect atoms (`apps/web/src/state/*`, `packages/client-runtime/src/state/*`)                                                                                                                                                                                                        |

Key consequence: **there is no `decider` to edit for thread commands.** Guards live either in the
pure project planner (`ProjectCommands.ts`) or inline in `Orchestrator.ts` command cases. For Maestro
we need only project-level guards (and optionally the thread-delete case).

---

## 2. Concept map: v1 Maestro → v2 equivalent

| v1 concept (file)                                                                                                                                                | v2 equivalent (file / symbol)                                                                                                                                                                      | Notes                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAESTRO_PROJECT_ID`, `MAESTRO_PROJECT_TITLE`, `MAESTRO_THREAD_TITLE`, `MAESTRO_WORKSPACE_DIRNAME`, `MAESTRO_RUNTIME_MODE` (`packages/contracts/src/maestro.ts`) | **keep this file**, extend with `MAESTRO_AGENT_ROLE`                                                                                                                                               | Only shared identity left. Note: `packages/contracts/src/index.ts` does **not** re-export this module today, which is why the surviving panel files fail to compile (see A.1/G).                              |
| `MaestroService.ensureMaestro` + `latestThreadId` + `workspaceRoot` (`apps/server/src/orchestration/Services/MaestroService.ts`)                                 | **new** `apps/server/src/maestro/MaestroService.ts` (tag id `"kcode/maestro/MaestroService"`; no clash — the v1 file is already deleted by the merge)                                              | Uses `ProjectService.getById/create` + `ThreadManagementService.dispatch("thread.create")`; `Semaphore.make(1)` for serialization, plus `startup.enqueueCommand` at the RPC edge.                             |
| `orchestration.ensureMaestro` RPC (`packages/contracts/src/orchestration.ts`, `ORCHESTRATION_WS_METHODS.ensureMaestro`)                                          | new `WS_METHODS.maestroEnsure = "maestro.ensure"` in `packages/contracts/src/rpc.ts` + `Rpc.make` + `WsRpcGroup.make` entry; handler in `apps/server/src/ws.ts`                                    | Contract schemas move into `packages/contracts/src/maestro.ts`.                                                                                                                                               |
| `packages/client-runtime/src/operations/maestro.ts` (`request(ORCHESTRATION_WS_METHODS.ensureMaestro, input)`)                                                   | `createEnvironmentRpcCommand(runtime, { label, tag: WS_METHODS.maestroEnsure })` inside `createOrchestrationEnvironmentAtoms` (`packages/client-runtime/src/state/orchestration.ts`)               | Both web (`apps/web/src/state/orchestration.ts`) and mobile (`apps/mobile/src/state/orchestration.ts`) then get `orchestrationEnvironment.ensureMaestro` **with the same call shape the panel already uses**. |
| decider guard "maestro project title/workspace are reserved"                                                                                                     | `planProjectCommand` `project.meta.update` case (`ProjectCommands.ts`) → `ProjectCommandInvariantError`                                                                                            | Pure, unit-testable.                                                                                                                                                                                          |
| decider guard "maestro project cannot be deleted"                                                                                                                | `planProjectCommand` `project.delete` case → `ProjectCommandInvariantError`                                                                                                                        | Also covers `projects.mutate`, CLI, MCP `kcode_project_delete`.                                                                                                                                               |
| decider guard "maestro threads cannot be deleted"                                                                                                                | optional: `planThreadDeletion` (`orchestration-v2/ThreadDeletion.ts`) + new tagged error, mapped in `Orchestrator.ts` `thread.delete` case                                                         | Recommend **allow** deleting conversations (see risks R6).                                                                                                                                                    |
| `maestro_spawn_thread` (cross-project spawn, creates project by path)                                                                                            | `kcode_thread_launch` (`apps/server/src/mcp/toolkits/project/tools.ts:135`) + `kcode_project_create` (same file)                                                                                   | Already available to in-thread agents; no fork code.                                                                                                                                                          |
| `maestro_find_projects`                                                                                                                                          | `kcode_project_list` / `kcode_project_read`                                                                                                                                                        |                                                                                                                                                                                                               |
| `maestro_read_thread` / `maestro_list_threads` / `maestro_wait_thread` / `maestro_send_thread` / `maestro_interrupt_thread`                                      | `kcode_thread_read`, `kcode_thread_list`, `kcode_thread_wait`, `kcode_thread_send`, `kcode_thread_interrupt` (`apps/server/src/mcp/toolkits/orchestrator/tools.ts`)                                | Tool names/semantics differ; persona must be rewritten in upstream vocabulary.                                                                                                                                |
| `maestro_read_file`                                                                                                                                              | **no v2 equivalent** (no MCP file-read tool exists)                                                                                                                                                | Keep a 60-line fork tool or drop (see B.4).                                                                                                                                                                   |
| `MAX_SPAWNS_PER_TURN = 8`                                                                                                                                        | none upstream                                                                                                                                                                                      | Drop. `delegate_task`/`kcode_thread_launch` are unbounded; the cost of spawning is the deterrent.                                                                                                             |
| `agentRole: "maestro"` on the provider session (`provider/Services/ClaudeAdapter.ts` input field, `ProviderCommandReactor` injection)                            | `ProviderAdapterV2RuntimePolicy.agentRole?: "maestro"` (`packages/provider-core/src/server/ProviderAdapter.ts:65`) set by `RuntimePolicyV2.resolve`                                                | Threads every adapter at once; no per-adapter plumbing of a new input field.                                                                                                                                  |
| `MAESTRO_SYSTEM_PROMPT` (`apps/server/src/provider/MaestroInstructions.ts`)                                                                                      | move the constant into `packages/provider-core/src/server/runtimeInstructions.ts` and append inside `buildRuntimeInstructions` when `agentRole === "maestro"`                                      | provider packages cannot import from `apps/server`.                                                                                                                                                           |
| Claude `disallowedTools: [Bash, Edit, Write, NotebookEdit, WebFetch]` (`provider/Layers/ClaudeAdapter.ts`, v1)                                                   | `claudeRuntimeQueryPolicyForRuntimePolicy` (`Adapters/ClaudeAdapterV2.ts:4055`) → new `disallowedTools` field on `ClaudeRuntimeQueryPolicy`, plumbed into `makeClaudeQueryOptions` (`:14763` area) |                                                                                                                                                                                                               |
| OpenCode `MAESTRO_OPENCODE_TOOLS` per-prompt `tools` map (`provider/Layers/OpenCodeAdapter.ts:79`)                                                               | OpenCode v2 has **no** per-prompt tools map; use session permission rules: `sessionRules(...)` in `packages/provider-opencode/src/server/v2/adapter.ts:499`                                        | Exact rule action names need verification (R4).                                                                                                                                                               |
| `ProjectionSnapshotQuery.searchThreads` exclusion                                                                                                                | `ThreadSearch.ts` SQL `eligible` CTE (`:298-320`)                                                                                                                                                  | plus client-side list filters (D).                                                                                                                                                                            |
| web `components/maestro/*` + `maestroStore.ts`                                                                                                                   | **keep**, fix drift (E)                                                                                                                                                                            | files survived the merge; not mounted.                                                                                                                                                                        |
| mobile `src/maestro/*`                                                                                                                                           | **keep**, fix drift (F)                                                                                                                                                                            | ditto.                                                                                                                                                                                                        |
| `MAESTRO_PROJECT_ID` filters in Sidebar/DraftHeroHeadline/SpawnDialog/ThreadFinder + mobile home/sidebar/new-task/showcase                                       | centralize in atoms: `projectRefsAtom`/`projectsAtom` (`packages/client-runtime/src/state/projectEntities.ts`) and `visibleThreadShellsAtom` (`packages/client-runtime/src/state/threadShell.ts`)  | one filter, web + mobile, all lists.                                                                                                                                                                          |

---

## 3. Part A — reserved project, `ensureMaestro` RPC, guards

### A.1 Contracts

**`packages/contracts/src/maestro.ts`** — keep the constants, add schemas + role:

```ts
import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import * as Schema from "effect/Schema";

export const MAESTRO_PROJECT_ID = ProjectId.make("maestro");
export const MAESTRO_PROJECT_TITLE = "Maestro";
export const MAESTRO_THREAD_TITLE = "Maestro";
export const MAESTRO_WORKSPACE_DIRNAME = "maestro";
export const MAESTRO_RUNTIME_MODE = "approval-required" as const;
/** Marks a thread's provider session as the orchestrator for adapters. */
export const MAESTRO_AGENT_ROLE = "maestro" as const;

export const MaestroEnsureInput = Schema.Struct({
  modelSelection: Schema.optionalKey(ModelSelection),
});
export type MaestroEnsureInput = typeof MaestroEnsureInput.Type;

export const MaestroEnsureResult = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
});
export type MaestroEnsureResult = typeof MaestroEnsureResult.Type;

/** `agentRole` shared by runtime policy and adapters. */
export const AgentRole = Schema.Literals(["maestro"]);
export type AgentRole = typeof AgentRole.Type;

export class MaestroEnsureError extends Schema.TaggedError<MaestroEnsureError>()(
  "MaestroEnsureError",
  { message: TrimmedNonEmptyString, cause: Schema.optional(Schema.Defect()) },
) {}
```

Also export it from `packages/contracts/src/index.ts` (`export * from "./maestro.ts";`) — it is **not**
exported today, which is why the surviving panel files that import `MAESTRO_PROJECT_ID` from
`@kcode/contracts` are currently broken.

**`packages/contracts/src/rpc.ts`**:

1. `WS_METHODS` (alphabetical near other `m…` entries, e.g. after `mcpGateway…`):
   `maestroEnsure: "maestro.ensure",`
2. Near `WsProjectsMutateRpc`:

```ts
const WsMaestroEnsureRpc = Rpc.make(WS_METHODS.maestroEnsure, {
  payload: MaestroEnsureInput,
  success: MaestroEnsureResult,
  error: Schema.Union([MaestroEnsureError, EnvironmentAuthorizationError]),
});
```

with `MaestroEnsureError` declared in `maestro.ts`:

```ts
export class MaestroEnsureError extends Schema.TaggedError<MaestroEnsureError>()(
  "MaestroEnsureError",
  { message: TrimmedNonEmptyString, cause: Schema.optional(Schema.Defect()) },
) {}
```

3. Add `WsMaestroEnsureRpc,` to the `WsRpcGroup.make(...)` list (`rpc.ts:2659`).
4. Add the import of the two schemas at the top of `rpc.ts`.

> Note: keep the _method-name namespace_ `maestro.` and not `orchestration.` — `ORCHESTRATION_V2_WS_METHODS`
> is a closed upstream surface (`dispatchCommand`, …) and adding a fork method there invites merge
> conflicts in the contracts module that upstream edits most.

### A.2 Server service

New file **`apps/server/src/maestro/MaestroService.ts`** (the v1 `orchestration/Services/` copy is already gone, see G):

```ts
export class MaestroServiceError extends Schema.TaggedError<MaestroServiceError>()(
  "MaestroServiceError",
  { message: TrimmedNonEmptyString, cause: Schema.optional(Schema.Defect()) },
) {}

export interface MaestroServiceShape {
  readonly ensure: (
    input?: MaestroEnsureInput,
  ) => Effect.Effect<MaestroEnsureResult, MaestroServiceError>;
  readonly workspaceRoot: string;
  /** Latest non-deleted conversation, for callers that only need the id. */
  readonly latestThreadId: Effect.Effect<Option.Option<ThreadId>, MaestroServiceError>;
}

export class MaestroService extends Context.Service<MaestroService, MaestroServiceShape>()(
  "kcode/maestro/MaestroService",
) {}
```

`make` dependencies (all present in `RuntimeLayer`):

```
ServerConfig.ServerConfig            // baseDir
Path.Path / FileSystem.FileSystem    // join + mkdir
Crypto.Crypto                        // randomUUIDv4 for command/thread ids
ProjectService.ProjectService        // getById / create
ThreadManagementService.ThreadManagementService  // dispatch(thread.create)
WorkspacePaths.WorkspacePaths        // normalizeWorkspaceRoot(createIfMissing)
ServerSettings.ServerSettingsService // settings.defaultModelSelection
ProviderRegistry.ProviderRegistry    // model fallback (see below)
Semaphore.Semaphore                  // ensurePermit (make(1))
```

Algorithm (mirrors v1 semantics, v2 calls):

1. `const workspaceRoot = path.join(serverConfig.baseDir, MAESTRO_WORKSPACE_DIRNAME)`.
2. `ensurePermit.withPermits(1)(...)`:
   a. `projectService.getById(MAESTRO_PROJECT_ID, { includeDeleted: true })`.
   - **Some & deletedAt === null** → reuse.
   - **Some & deletedAt !== null** → fail with `MaestroServiceError("The Maestro project was deleted…")`;
     the guard in A.3 prevents this, so this is only an old-database case.
   - **None** → `workspacePaths.normalizeWorkspaceRoot(workspaceRoot, { createIfMissing: true })`,
     then
     ```ts
     projectService.create({
       commandId: CommandId.make(yield * crypto.randomUUIDv4()),
       projectId: MAESTRO_PROJECT_ID,
       title: MAESTRO_PROJECT_TITLE,
       workspaceRoot, // path.join(serverConfig.baseDir, MAESTRO_WORKSPACE_DIRNAME)
       createWorkspaceRootIfMissing: true, // mkdir -p; create() also normalizes + stat-checks
       defaultModelSelection: yield * resolveDefaultModelSelection(),
     });
     ```
     `ProjectCreateInput` = `ProjectCreatePayload & { commandId: CommandId; projectId: ProjectId }`
     (`packages/contracts/src/project.ts:209`). `ProjectService.create` (`:609`) already calls
     `normalizeWorkspaceRoot(..., { createIfMissing })`, so the extra
     `WorkspacePaths.normalizeWorkspaceRoot` call is optional (only needed if you want to log or
     pre-validate the path).
     `ProjectWorkspaceConflictError`/`ProjectInvalidError` (“already exists”) race → re-read and
     continue (another client won).
     b. Latest conversation: `threadManagement.getShellSnapshot({ location: "active", projectId: MAESTRO_PROJECT_ID })`
     then pick the newest by `updatedAt`/`createdAt`, skipping `lineage.relationshipToParent === "subagent"`
     (shells are never deleted threads — deleted ones are not projected — so no `deletedAt` check is
     possible or needed; `archivedAt !== null` is fine for Maestro to reopen, v1 ignored it too).
     (v1 used `getShellSnapshot()` + `latestThreadOf()`; projectId-scoped is cheaper.)
     c. None → create, **server-side dispatch**:
   ```ts
   const threadId = ThreadId.make(yield * crypto.randomUUIDv4);
   yield *
     threadManagement.dispatch({
       type: "thread.create",
       createdBy: "system",
       creationSource: "server",
       commandId: CommandId.make(yield * crypto.randomUUIDv4),
       threadId,
       projectId: MAESTRO_PROJECT_ID,
       title: MAESTRO_THREAD_TITLE,
       modelSelection: input?.modelSelection ?? yield * resolveDefaultModelSelection(),
       runtimeMode: MAESTRO_RUNTIME_MODE,
       interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
       branch: null,
       worktreePath: null,
     });
   ```
   Re-read the snapshot; if still none → `MaestroServiceError`. Return
   `{ projectId: MAESTRO_PROJECT_ID, threadId }`.
3. `resolveDefaultModelSelection()`: `settings.defaultModelSelection` when set, else first
   **enabled + installed + ready** `ServerProvider` from `ProviderRegistry.getProviders`
   (`apps/server/src/provider/ProviderRegistry.ts:65`) with a
   non-empty `models`, using `{ instanceId: provider.instanceId, model: provider.models[0].slug }`.
   If none → `MaestroServiceError("No provider is ready to run Maestro.")` (the RPC error the panel
   already renders as "Maestro could not start").

> Do **not** call `ThreadLaunchService.launch` here: it needs a `workspaceStrategy` and can start a
> run; ensure must be idempotent and side-effect-light. `thread.create` + `dispatch` is what the
> client does for "new conversation" today (`packages/client-runtime/src/operations/commands.ts:536`).

### A.3 Guards (v1 parity)

**`apps/server/src/orchestration-v2/ProjectCommands.ts`**

- `project.meta.update` case, right after `const project = activeProject`:

```ts
if (
  project.projectId === MAESTRO_PROJECT_ID &&
  (command.title !== undefined || command.workspaceRoot !== undefined)
) {
  return invariant(
    "The Maestro project's title and workspace root are reserved and cannot be changed.",
  );
}
```

Allowed on purpose: `defaultModelSelection`, `pinned`, `archived`, `scripts`, `projectIcon`,
`trackedFolders` — the user may tune those and none break Maestro's identity. (v1 blocked only
title + workspaceRoot; keep parity.)

- `project.delete` case:

```ts
if (command.projectId === MAESTRO_PROJECT_ID) {
  return invariant("The Maestro project cannot be deleted.");
}
```

Tests: extend `apps/server/src/orchestration-v2/ProjectCommands.test.ts` (pure planner tests, no DB)
with three cases: meta title blocked, meta workspaceRoot blocked, delete blocked, plus a negative
(defaultModelSelection update still succeeds).

**Thread deletion (optional, default: allow).** If you want v1 parity, add to
`apps/server/src/orchestration-v2/ThreadDeletion.ts`:

```ts
export class ThreadDeletionReservedProjectError extends Schema.TaggedError<…>()(
  "ThreadDeletionReservedProjectError",
  { threadId: ThreadId, projectId: ProjectId },
) {}
```

returned when `projection.thread.projectId === MAESTRO_PROJECT_ID`, widen `planThreadDeletion`'s error
type, and map it in `Orchestrator.ts`'s `thread.delete` case (`:17106`) to
`OrchestratorCommandRejectedError`. Callers to touch: `ProjectService.deleteChildThread` (`:786`) and
the orchestrator cascade. **Recommendation: skip this.** A deleted conversation is recreated by the
next `ensure`, and blocking deletion gives no safety (a thread has no power a project does not).

### A.4 Wiring

1. `apps/server/src/orchestration-v2/runtimeLayer.ts`: next to `layerThreadLaunchProvided`, add

```ts
const layerMaestroProvided = MaestroService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerProjectService,
      layerThreadManagementProvided, // runtimeLayer.ts:293
      WorkspacePaths.layer, // apps/server/src/workspace/WorkspacePaths.ts:212
    ),
  ),
);
```

and export it in `layerProduction` (`:452`). `ServerConfig`, `ServerSettingsService`,
`ProviderRegistry`, `Path`, `FileSystem`, `Crypto` come from the outer server layer (same as
`layerProjectService` uses). 2. `apps/server/src/ws.ts`: in `layerWsRpc` (`:1459`), next to `const projectService = yield* ProjectService.ProjectService;`
add `const maestro = yield* MaestroService.MaestroService;`; in the `handlers` map (`:2154`) add

```ts
[WS_METHODS.maestroEnsure]: (input) =>
  startup.enqueueCommand(maestro.ensure(input)).pipe(
    Effect.mapError((cause) => new MaestroEnsureError({
      message: "Failed to prepare the Maestro conversation.",
      cause,
    })),
  ),
```

`startup.enqueueCommand` (`serverRuntimeStartup.ts:111`) makes the RPC wait for server readiness
(and queues meanwhile). It does **not** serialize calls once the server is ready — it runs the effect
directly — so the service's own `Semaphore.make(1)` is what makes concurrent ensures converge, and it
must also cover internal callers (startup bootstrap, other server code). Keep both.

### A.5 Client atoms

`packages/client-runtime/src/state/orchestration.ts`, inside
`createOrchestrationEnvironmentAtoms`, add to the returned object:

```ts
ensureMaestro: createEnvironmentRpcCommand(runtime, {
  label: "environment-data:orchestration:ensure-maestro",
  tag: WS_METHODS.maestroEnsure,
}),
```

No `onSuccess` needed: project + thread creation commit events that arrive over
`subscribeShell`, so the shell picks them up. (Optional: also `refreshTrigger` the shell snapshot on
success if a cold client races the subscription.)

Types: `EnvironmentRpcSuccess<"maestro.ensure">` = `{ projectId, threadId }` — exactly what
`MaestroStore.setThreadRef` and mobile's `MaestroConversation` need.

---

## 4. Part B — toolkit + capability grant for Maestro threads

### B.1 What already exists (do not re-implement)

`McpSessionRegistry.issue` gives **every** in-thread provider session
`capabilities = {orchestration, worktree, pull-requests, issues} (+ preview/device/background-wait
when enabled)` (`McpSessionRegistry.ts:126-155`; the same set is assembled in
`ProviderSessionManager.prepareMcpSession`, `:731`). `McpHttpServer.layerTools` registers every
toolkit unconditionally (`McpHttpServer.ts:1457`), including `layerOrchestratorToolkit` (`:1358`)
and `layerProjectRegistration`. Access control is per **tool** via `McpToolAccess`:

- `orchestrator/tools.ts`: `orchestrator_capabilities`, `delegate_task`, `task_status`,
  `task_cancel`, `kcode_workflow_stop`, `kcode_background_wait`, `schedule_task`,
  `list_scheduled_tasks`, `delete_scheduled_task`, `request_secret`, `create_threads`,
  `kcode_thread_list`, `kcode_thread_read`, `kcode_thread_update`, `kcode_thread_send`,
  `kcode_thread_wait`, `kcode_thread_interrupt`, `kcode_thread_handoff`,
  `kcode_environment_links`, `kcode_environment_link`, `kcode_environment_unlink`.
- `project/tools.ts`: `kcode_thread_launch` (`:135`), `kcode_thread_import`, `kcode_project_list`,
  `kcode_project_read`, `kcode_project_create`, `kcode_project_update`, `kcode_project_delete`,
  `kcode_project_clone`. `kcode_thread_launch` is gated by `McpToolAccess.startsThreads`
  (`toolkits/project/handlers.ts:231`) so a child can never exceed the caller's runtime/interaction
  mode.
- `thread/tools.ts`: `kcode_thread_organize`, `kcode_queue`, `kcode_pending_request`,
  `kcode_thread_configure`, `kcode_thread_transfer`, `kcode_thread_search`,
  `run_scheduled_task_now`, `kcode_submit_output`.
- `environment/tools.ts`: `kcode_environment_read`, `kcode_environment_preferences_update`,
  `kcode_mcp_servers_read`, `kcode_mcp_server_update`.

**Therefore: no server registration work is needed for Maestro to have orchestration tools.** The
only thing that changes is the _persona_ (so the model uses the right names) and the _restrictions_
(Part C).

### B.2 What the fork's v1 tools must become

Persona rewrite (see C.3) maps:

| v1 tool                             | v2 tool to use                                                           | Gotchas to state in the persona                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maestro_find_projects`             | `kcode_project_list` (+ `kcode_project_read`)                            | paginated (`cursor`); pass `environmentId` only for linked machines.                                                                                                                                                                                                                                                                                                                      |
| `maestro_spawn_thread`              | `kcode_project_create` (when the path is new) then `kcode_thread_launch` | `kcode_thread_launch` needs an existing `projectId`; `projectId` omitted inherits the caller's project — for Maestro the _caller's_ project is `maestro`, so **always pass `projectId`**. Same for `workspaceStrategy`: default is `root` (the project checkout), which is what Maestro's spawn did.                                                                                      |
| `maestro_send_thread`               | `kcode_thread_send`                                                      | `mode: queue` (default) vs `steer` semantics differ; document `mode:"steer"` and `queue`.                                                                                                                                                                                                                                                                                                 |
| `maestro_read_thread`               | `kcode_thread_read`                                                      | returns a bounded transcript + work state.                                                                                                                                                                                                                                                                                                                                                |
| `maestro_list_threads`              | `kcode_thread_list`                                                      | filter by `projectId` or `allProjects: true`.                                                                                                                                                                                                                                                                                                                                             |
| `maestro_wait_thread`               | `kcode_thread_wait`                                                      |                                                                                                                                                                                                                                                                                                                                                                                           |
| `maestro_interrupt_thread`          | `kcode_thread_interrupt`                                                 |                                                                                                                                                                                                                                                                                                                                                                                           |
| (new) delegate with a result object | `delegate_task` + `task_status`/`task_cancel`                            | **`delegate_task` runs the child in the caller's project** (hard constraint, `OrchestratorMcpService.ts:3078-3087`): for Maestro this is the `maestro` project, which is _not_ where work should happen. Tell the persona: use `kcode_thread_launch` for project work, `delegate_task` only for in-project scratch work. Optionally hide `delegate_task` from Maestro sessions (see B.3). |

### B.3 Should Maestro see `delegate_task`/`create_threads` at all?

Both create **subagent children of the Maestro thread, inside the `maestro` project**. That produces
threads whose workspace is `${baseDir}/maestro` — exactly what v1 forbade
(`MaestroProjectTargetError`).

Options, in order of preference:

1. **Persona-only** (cheapest): state in the persona that project work is `kcode_thread_launch` only.
   Accept that a misbehaving model can create a `maestro`-project subagent; the child can only read
   the empty Maestro folder, so the damage is a wasted run, not a wrong edit.
2. **Refuse them in the handler** (recommended; ~6 lines each). The `EnabledWhen` mechanism cannot
   express this: the predicate is synchronous and the fiber context carries only
   `McpInvocationScope` (threadId, no project), so it cannot read the projection. Put the check where
   the caller is already loaded instead:
   ```ts
   // OrchestratorMcpService.delegateTask and .createThreads, right after loadThreadCaller/loadCaller
   if (parent.thread.projectId === MAESTRO_PROJECT_ID) {
     return (
       yield *
       failure(
         "invalid_request",
         "Delegated tasks run in the caller's project, and the Maestro project is not a workspace. " +
           "Create or pick a project with kcode_project_list, then start work with kcode_thread_launch.",
       )
     );
   }
   ```
   `loadThreadCaller` returns `{ scope, parent }`, so `parent.thread.projectId` is available in both
   functions (`OrchestratorMcpService.ts:3059`, `:3492`). `kcode_thread_launch` stays available.
3. Leave as is. Not recommended (silent behavior change vs v1).

### B.4 `maestro_read_file`

No v2 toolkit reads arbitrary files (confirmed: no `read_file` tool outside the maestro toolkit).
Two options:

- **(a) Drop it.** Maestro reads what threads report (`kcode_thread_read`) and what projects say
  (`kcode_project_read`); if it must inspect a file it spawns a thread. This narrows capability and
  is truest to "chat-only".
- **(b) Keep a single fork tool** `maestro_read_file`. Port the v1 handler almost verbatim — it only
  depends on `FileSystem`, `Path`, `McpInvocationContext` (`handlers.ts:596` area) — but move it into
  `apps/server/src/mcp/toolkits/orchestrator/tools.ts` (as `kcode_read_file`) or a tiny
  `toolkits/maestroReadFile/` and register it in `layerTools`. Keep the same guards (home + state
  dir roots, deny secrets dirs, 256 KiB cap).

Recommendation: **(a) drop**, and document it in the persona ("you cannot read files; ask a thread or
read the project's scripts"). If the acceptance test needs Maestro to read a config file, do (b).

### B.5 Spawn cap / self-steering

- Spawn cap: dropped upstream. If you want it, count `subagent.updated` children created in the
  current run inside `kcode_thread_launch`'s handler; not worth it — `kcode_thread_launch` creates
  _top-level_ threads, so the v1 cap (children of a Maestro turn) has no exact equivalent anyway.
- Self-steering (`MaestroSelfSteeringError`): keep as a handler guard in `kcode_thread_send` /
  `kcode_thread_interrupt`? Upstream already refuses a thread acting on itself where it matters
  (`assertTargetWithinLimits` uses caller modes; self-send is legal). Add nothing; the persona rule
  ("never message yourself") is enough.

---

## 5. Part C — persona + chat-only enforcement, per provider

### C.1 One flag, threaded once

1. **`packages/provider-core/src/server/ProviderAdapter.ts`** — `ProviderAdapterV2RuntimePolicy`
   (`:65`):

```ts
export const ProviderAdapterV2RuntimePolicy = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  cwd: Schema.NullOr(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  maxRuntimeMode: Schema.optional(RuntimeMode),
  workspace: Schema.optional(ProviderAdapterV2RuntimeWorkspace),
  /** KCode's own agent role for this thread; adapters restrict tools and add the persona. */
  agentRole: Schema.optional(Schema.Literal("maestro")),
});
```

2. **`apps/server/src/orchestration-v2/RuntimePolicy.ts`** — in `RuntimePolicyV2.resolve` where the
   policy is made (`:193`), add:

```ts
const agentRole = input.thread.projectId === MAESTRO_PROJECT_ID ? ("maestro" as const) : undefined;
…
...(agentRole === undefined ? {} : { agentRole }),
```

Also **clamp the mode** here so no client command can escalate a Maestro thread:

```ts
runtimeMode:
  agentRole === "maestro"
    ? "approval-required"
    : providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
```

(`layerWithOverride` spreads `...policy`, so the flag survives.) 3. `providerThreadLoadKey` (`ProviderSessionManager.ts:474`) already JSON-stringifies
`runtimePolicy`, so a change reopens sessions — free correctness.

### C.2 Persona

Move `MAESTRO_SYSTEM_PROMPT` from `apps/server/src/provider/MaestroInstructions.ts` into
`packages/provider-core/src/server/runtimeInstructions.ts` (same file as
`PULL_REQUEST_LINKING_INSTRUCTIONS`), and change `buildRuntimeInstructions`:

```ts
export function buildRuntimeInstructions(runtime: {
  harness: string;
  agentFeedback?: AgentFeedbackMode;
  model?: string;
  modelName?: string;
  reasoningEffort?: string;
  pullRequestLinking?: boolean;
  runtimePolicy?: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace" | "agentRole">;
}): string {
  …
  const linked = …;
  const persona = runtime.runtimePolicy?.agentRole === "maestro" ? `\n\n${MAESTRO_SYSTEM_PROMPT}` : "";
  return [linked + feedback + persona, ...(workspace === "" ? [] : [workspace])].join("\n\n");
}
```

This reaches: ACP + Antigravity + Cursor + Kiro + Fx + Muse + OpenCode (+ Pi via its MCP extension
only if you extend it) because they already pass `runtimePolicy` (verified call sites:
`provider-acp/src/server/adapter.ts:11054`, `provider-cursor/.../adapter.ts:3043`,
`provider-muse/.../adapter.ts:2214`, `provider-opencode/src/server/v2/adapter.ts:4724`).

Two exceptions needing explicit plumbing:

- **Claude** (`ClaudeAdapterV2.ts:2861`) calls it with a _synthetic_ policy
  `{ cwd: input.cwd, workspace: input.workspace }`. Add `agentRole?: "maestro"` to the
  `makeClaudeQueryOptions` input type (`:2694` region) and pass it through from
  `openQuery` (`turnInput.runtimePolicy.agentRole`), then
  `buildRuntimeInstructions({ …, runtimePolicy: { cwd: input.cwd, workspace: input.workspace, agentRole: input.agentRole } })`.
- **Codex** (`apps/server/src/provider/CodexDeveloperInstructions.ts:58`) —
  `buildCodexAdditionalContext(runtime, tools)`; add `agentRole?: "maestro"` to `CodexRuntimeInfo`
  and pass `input.runtimePolicy.agentRole` from `CodexAdapterV2.buildCodexTurnStartParams`
  (`:1003-1015`). Codex truncates `additionalContext` values at ~4 KB
  (`CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000`): keep the persona **under ~2.5 KB** or it is
  silently dropped. Current v1 prompt is ~2 KB — check and trim.

Persona content changes (rewrite for v2 vocabulary):

- tools section: `kcode_project_list`, `kcode_project_create`, `kcode_thread_launch`,
  `kcode_thread_read/send/wait/interrupt/list`, `kcode_thread_search`.
- "chat-only" section unchanged (no shell, no edits, never claim a change).
- explicit: "`delegate_task` runs in _your_ project. Never use it for project work."
- explicit: "never spawn into the Maestro project."
- keep the "hard rules" voice of v1 (it was written for terse models).

### C.3 Provider-by-provider enforcement

| Provider / adapter                                                                                                            | Chat-only mechanism                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Where |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| **Claude** (`Adapters/ClaudeAdapterV2.ts`)                                                                                    | `disallowedTools: ["Bash","Edit","Write","NotebookEdit","WebFetch"]` (v1 list) **and** keep `approval-required` (already forced in C.1). Implement as: add `disallowedTools?: ReadonlyArray<string>` to `ClaudeRuntimeQueryPolicy` (`:4030`), set it in `claudeRuntimeQueryPolicyForRuntimePolicy` when `runtimePolicy.agentRole === "maestro"`, include it in `claudeRuntimeQueryPolicyKey` (`:4318`) so a live query reopens if the role changes, and pass it at the `makeClaudeQueryOptions` call next to `allowedTools` (`:14763`). The logger already accepts it (`:1440`).                                |
| **Codex** (`Adapters/CodexAdapterV2.ts`)                                                                                      | **read-only sandbox**, independent of the thread's mode: in `buildCodexTurnStartParams` (`:968-975`), if `runtimePolicy.agentRole === "maestro"` force `sandboxPolicy = { type: "readOnly" }` and `approvalPolicy = "untrusted"` (skip `decodeTurnSandboxPolicy(input.runtimePolicy.sandboxPolicy)`). Codex then denies writes/`apply_patch` at the OS boundary; reads + `shell` reads still work, which is acceptable ("Maestro never edits"). Also skip Codex native subagents? leave as is.                                                                                                                  |
| **OpenCode v2** (`packages/provider-opencode/src/server/v2/adapter.ts`)                                                       | No per-prompt `tools` map in the v2 SDK. Use **session permission rules**: `sessionRules(...)` (`:499`) is where the mode rules are built; when `policy.agentRole === "maestro"`, prepend deny rules for the mutating tools — at minimum `rule("shell","deny")` and `rule("edit","deny")` (these are the two actions KCode's own rules already use, `:513-514`). `rulesFor(...)` is called at `session.create` (`:5161`) and on each rule write (`writeRules`, `:4253`), so allow both. **Verify the exact action names for write/patch/webfetch/todowrite in the pinned OpenCode schema before landing** (R4). |
| **ACP** (`packages/provider-acp/src/server/adapter.ts`) and **Antigravity** (`Adapters/AntigravityAdapterV2.ts` → ACP flavor) | No tool allowlist in ACP. Enforcement is `runtimePolicy.enforcement: "client-boundary"`: every write becomes a KCode approval request (and Maestro is pinned to `approval-required`), so an edit cannot happen silently. Persona via `buildRuntimeInstructions`. Add `agentRole` to the persona only.                                                                                                                                                                                                                                                                                                           |
| **Cursor** (`packages/provider-cursor`)                                                                                       | Same as ACP (approval-gated writes) + persona. Cursor has its own shell tool; do **not** claim it is blocked — say "writes require user approval".                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Muse** (`packages/provider-muse`)                                                                                           | Persona only; writes go through `turn/start` approvals per runtime mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Kiro / Fx** (ACP registry flavors)                                                                                          | Persona only (ACP path).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Pi** (`packages/provider-pi`)                                                                                               | Instructions come from its MCP extension (`mcpExtensionSource.ts`), not `buildRuntimeInstructions`; Pi gets **no persona** without extra work. Acceptable: Pi is a Labs-ish driver. If needed, thread `agentRole` into the extension source payload later.                                                                                                                                                                                                                                                                                                                                                      |

Regression rule to encode in tests: for a Maestro thread, Claude's query policy must contain the
`disallowedTools` list, Codex's turn params must carry `sandboxPolicy.type === "readOnly"`, and the
runtime instructions must contain `You are Maestro`.

---

## 6. Part D — search + list exclusion

Three independent leak paths. Fix all three.

### D.1 Server thread search (command palette / MCP)

`apps/server/src/orchestration-v2/ThreadSearch.ts` has **four** queries that must skip the maestro
project. Add one shared `sql` fragment helper (e.g. a `notMaestro(column)` that renders
`<column> <> $MAESTRO_PROJECT_ID`) and apply it to each:

1. `eligible` CTE in `searchMessages` (`:298-320`) — message hits
   (`AND threads.project_id <> ${MAESTRO_PROJECT_ID}` next to `projects.deleted_at IS NULL`).
2. `titleCandidates` (`:536-549`) — title hits, and it is the query `searchThreads` uses for
   candidates, so **without this the command palette still shows Maestro titles**.
3. `olderSettledTitleCandidates` (`:551-580`) — the “older settled” shelf.
4. `olderSettledIds` (`:582-597`) — the id page behind it.

This covers `ORCHESTRATION_V2_WS_METHODS.searchThreads`
(`ThreadSearch.searchThreadsWithOlderSettledRows`, `ws.ts:2131`), the in-thread find RPC path, and
MCP `kcode_thread_search` (`toolkits/thread/handlers.ts:148` → `ThreadSearch.searchThreads`).

`ThreadFind.ts` (in-thread Cmd+F) needs nothing: it only ever reads one thread by id.

### D.2 Client list atoms (sidebar, palette, mobile home, new-task pickers)

Do it **once**, in `packages/client-runtime`, not per component:

- `packages/client-runtime/src/state/projectEntities.ts` — `projectRefsAtom` (`:91`) and
  `projectsAtom` (`:106`): drop refs/rows whose `projectId === MAESTRO_PROJECT_ID`.
  Point reads (`projectAtom(ref)`) stay complete, exactly like `threadShellsAtom` vs
  `visibleThreadShellsAtom`.
- `packages/client-runtime/src/state/threadShell.ts` — `visibleThreadShellsAtom` (`:857`): extend the
  filter with `thread.projectId !== MAESTRO_PROJECT_ID` (keep `threadShellsAtom` and
  `threadShellAtom` complete so drafts/outboxes/permission checks still resolve Maestro threads).
  This automatically covers web `useThreadShells()`, the command palette, `RightPanelTabs`, mobile
  `useVisibleThreadShells()`, `steadyNavigationThreadShellsAtom` (both atom factories share this
  code) and `homeThreadList`.
- **Do not** filter `environmentThreadShells.threadShellsForProjectRefsAtom` /
  `environmentThreadRefsAtom` / `environmentProjects.environmentProjectRefsAtom` — the panel needs
  the `maestro` project and its threads through those paths.

With this, the v1 per-component filters become unnecessary:
`Sidebar.tsx`, `chat/DraftHeroHeadline.tsx`, mobile `HomeRouteScreen.tsx`,
`ThreadNavigationSidebar.tsx`, `new-task-flow-provider.tsx`, `ShowcaseCaptureCoordinator.tsx` need
**no** Maestro special case. (`MaestroSpawnDialog`/`MaestroThreadFinder` still filter `useProjects()`
themselves in v1 — after D.2 that filter is redundant but harmless; keep it for defense in depth.)

### D.3 MCP thread listing (Maestro's own tool surface)

`OrchestratorMcpService.listThreads` (`:3724`): after `listProjectThreads`, add

```ts
.filter((thread) => projectId === MAESTRO_PROJECT_ID || thread.projectId !== MAESTRO_PROJECT_ID)
```

(i.e. only hide the maestro project's threads from listings that are _not_ already scoped to it).
`ActiveThreadListEntry` carries `projectId`, so this is type-safe. Same consideration for
`kcode_thread_search` if Maestro can search its own conversations — leave that working (it is
scoped by `projectId` argument).

---

## 7. Part E — web panel port (v0.1.14 structure)

### E.1 What survived and what drifted

Files present, unmounted, and referencing removed modules:

```
apps/web/src/components/maestro/{MaestroDock,MaestroPanel,MaestroHeader,MaestroEmptyState,
  MaestroMonogram,MaestroSpawnDialog,MaestroThreadFinder,maestro.logic,useMaestroProviderCatalog}.tsx|ts
apps/web/src/maestroStore.ts
```

Verified by running the web typecheck in this tree
(`cd apps/web && ../../node_modules/.bin/effect-tsgo tsrs --noEmit`): **24 errors, all of them in
`src/components/maestro/*`, plus one pre-existing unrelated error** in
`components/onboarding/WelcomePage.tsx:154` (`useManagedPolicy` is not defined — landed by the merge,
not caused by Maestro; do not chase it). Fix list, in the order the compiler reports it:

| File:line                                                                                            | Error                                                  | Fix                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MaestroDock.tsx:1`, `MaestroPanel.tsx:2-4`, `MaestroSpawnDialog.tsx:7`, `MaestroThreadFinder.tsx:2` | `@kcode/contracts` has no `MAESTRO_*`                  | export `./maestro.ts` from `packages/contracts/src/index.ts` (A.1)                                                                                                                                                                                                                                               |
| `MaestroDock.tsx:109,118`, `MaestroPanel.tsx:129`, `MaestroThreadFinder.tsx:156`                     | `EnvironmentThreadShell.latestTurn` does not exist     | it is `latestRun: ThreadRunSummary \| null` (`packages/client-runtime/src/state/models.ts:84,208`); the running test is `shell.latestRun?.status === "running"` (also accept `"preparing" \| "starting" \| "queued"` if you want the pill lit during startup)                                                    |
| `MaestroDock.tsx:122,133`                                                                            | `"maestro.toggle"` is not a `KeybindingCommand`        | E.5 (contracts `STATIC_KEYBINDING_COMMANDS` + defaults)                                                                                                                                                                                                                                                          |
| `MaestroHeader.tsx:117`                                                                              | `ProviderModelPicker` now **requires `environmentId`** | pass `environmentId` (the panel already has it) next to `activeInstanceId`/`model`                                                                                                                                                                                                                               |
| `MaestroPanel.tsx:12`                                                                                | `useThread` does not exist                             | `useThreadShell(threadRef)` (`state/entities.ts:162`)                                                                                                                                                                                                                                                            |
| `MaestroPanel.tsx:68` (+ `:104` `result.value` is `unknown`)                                         | `orchestrationEnvironment.ensureMaestro` missing       | A.5 adds it; the `unknown` error disappears with the typed command                                                                                                                                                                                                                                               |
| `MaestroPanel.tsx:234`                                                                               | `ChatView` rejects `presentation`                      | E.3                                                                                                                                                                                                                                                                                                              |
| `MaestroSpawnDialog.tsx:200,205`                                                                     | `string \| Msg` is not a `ReactNode`                   | v0.1.14 types `runtimeModeConfig[...].label` as `string \| Msg` (`components/chat/runtimeModeConfig.ts:16-18`). Resolve it: `const messages = useMessages();` (from `gt-react`) then `{messages(runtimeModeConfig[state.runtimeMode].label)}` — the idiom used by `components/ComposerContextPermissions.tsx:57` |
| `useMaestroProviderCatalog.ts:15`                                                                    | `sortProviderInstanceEntries` is not exported          | use `providerInstanceEntriesFor(providers, settings, null)`, which derives + brands + sorts (`providerInstances.ts:190`)                                                                                                                                                                                         |
| `useMaestroProviderCatalog.ts:31`                                                                    | `environment.serverConfig.providers` no longer exists  | providers live apart from presentations: `useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS` (`state/environments.ts:58`), settings stay `useEnvironmentSettings(environmentId)`                                                                                                            |
| `useMaestroProviderCatalog.ts:36`                                                                    | `applyProviderInstanceSettings` now takes 3 args       | third arg is `projectId: ProjectId \| null` → `null`                                                                                                                                                                                                                                                             |
| `MaestroPanel.tsx:68-110` (`ensureMaestro`)                                                          | see also `maestroStore` shape                          | the store's `threadRefByEnvironment` is keyed by environment — unchanged                                                                                                                                                                                                                                         |

Everything else in the panel compiles: `Dialog*`, `Select*`, `Menu*`, `Tooltip*`, `Button`,
`Textarea`, `Input`, `toastManager`, `useResizableWidth`, `useComposerDraftStore`,
`useThreadShellsForProjectRefs`, `useEnvironments`, `usePrimaryEnvironmentId`,
`useThreadSearch`, `EMPTY_SERVER_PROVIDERS`, `createModelSelection`,
`resolveAppModelSelectionForInstance`, `runtimeModeConfig`/`runtimeModeOptions` (all verified
present).

### E.2 Where the panel mounts

`apps/web/src/components/AppSidebarLayout.tsx` renders the app chrome (`Sidebar`, `{children}`,
`BackgroundThreadAnnouncer`, `SidebarControl`). Add after `{children}`:

```tsx
<MaestroDock />
```

and import it. That is exactly what the v1 file's docstring says ("Mounted once by
`AppSidebarLayout`"). `AppSidebarLayout` wraps every authenticated route (`AppRoot.tsx` → router →
layout), so the pill persists across navigation.

The dock is `position: fixed` at
`top-[calc(var(--workspace-topbar-height)+0.5rem)] right-[var(--workspace-controls-right)]`, which
collides with `PanelLayoutControls` (`components/chat/PanelLayoutControls.tsx:209,256`, `z-50`).
Give Maestro `z-(--z-maestro)` **above** those (`47`) and keep it `pointer-events-auto` only on
itself (the dock wrapper is `pointer-events-none`), which the v1 code already does. If the pill
overlaps the right-panel controls on narrow windows, offset by the panel control width — check
visually, not by test.

### E.3 `ChatView` "panel" presentation (small: 3 touch points)

Re-add to `ChatView.tsx`:

```ts
presentation?: "page" | "panel";   // in both union arms, next to reserveTitleBarControlInset
…
const isPanelPresentation = props.presentation === "panel";
```

Then (v2 has exactly three touch points):

1. `showComposerContextStrip` (`ChatView.tsx:2071`): add `!isPanelPresentation &&` to the condition —
   it feeds `ComposerSurface.Shell contextRow` (`:4075`) and the two render sites (`:4224`,
   `:4284`), so one gate hides the whole strip.
2. Page-level keyboard shortcuts: `useChatShortcuts({ enabled: activeThreadId !== null &&
   !backgroundThread && !isPanelPresentation, … })` (`ChatView.tsx:3098`). Keep the composer's own
   send/edit keys (they live in the composer, not this hook).
3. Do **not** set `reserveTitleBarControlInset` (the panel already passes `false`).

Nothing else: v1 only touched the strip and the page-level shortcut handler.

Alternative (avoid touching upstream `ChatView`): mount the panel's chat with `embedded` semantics —
**no**, `embedded` is a `SideChatParentPanel` object with side-chat behaviors (no header, no
right-panel controls, keyboard handling differs). A `presentation` flag is smaller and matches what
v1 shipped.

### E.4 Theme tokens

`apps/web/src/index.css`: inside the app-layer block next to `--z-sheet: 46;` add
`--z-maestro: 47;` (comment: "Maestro dock, above right-panel controls"). Add the accent color where
the theme's `--color-*` tokens are declared (search `--color-maestro` in v1's index.css:
`git show 491d657e4d:apps/web/src/index.css | grep -n maestro`), or simplest: replace
`bg-maestro-accent` / `text-maestro-accent` in the panel with `bg-primary` / `text-primary`. The
monogram SVG uses hard-coded colors (`MaestroMonogram.tsx`) and needs nothing.

### E.5 Keybinding

1. `packages/contracts/src/keybindings.ts` — `STATIC_KEYBINDING_COMMANDS`: add `"maestro.toggle"`
   (put it next to `"rightPanel.toggle"`).
2. `packages/shared/src/keybindings.ts` — `DEFAULT_KEYBINDINGS`: add
   `{ key: "mod+alt+m", command: "maestro.toggle" }` (v1 default; `mod+alt+b` is right panel,
   `mod+shift+b` is now `threadPanel.toggle`).
3. Replace the raw `window.addEventListener("keydown", …, true)` in `MaestroDock.tsx` with the
   0.1.14 dispatcher, so the key respects `data-keybinding-capture`, the model picker, and
   user rebinds:

```tsx
useEffect(
  () =>
    registerCommands(
      {
        "maestro.toggle": () => {
          applyDockAction("toggle");
        },
      },
      { capture: true },
    ),
  [applyDockAction],
);
```

(`registerCommands(commands, { capture: true })`, `apps/web/src/shortcuts/dispatcher.ts:141`.)
`shortcutLabelForCommand(keybindings, "maestro.toggle")` keeps the tooltip label working.

### E.6 Model picker / provider catalog for the panel

`useMaestroProviderCatalog(environmentId)` is the right shape. Fix only:
`providerInstanceEntriesFor(providers, settings, null)` + `getCustomModelOptionsByInstance(settings, providers)`

- `resolveDefaultProviderModelSelection(providers, settings.defaultModelSelection)` — all still
  exported. `ProviderModelPicker` still takes `instanceEntries` + `modelOptionsByInstance` +
  `activeInstanceId`/`model` (`components/chat/ProviderModelPicker.tsx:91`), so `MaestroHeader`
  compiles.

### E.7 Conversation browser (environment picker + thread shells)

Already built on the right v2 primitives:

- environments: `useEnvironments()` / `usePrimaryEnvironmentId()` (`state/environments.ts:43,71`).
- conversations of the reserved project: `useThreadShellsForProjectRefs([{ environmentId,
  projectId: MAESTRO_PROJECT_ID }])` (`state/entities.ts:152` →
  `environmentThreadShells.threadShellsForProjectRefsAtom`) — this path is unfiltered by D.2 by
  design.
- "new conversation": `threadEnvironment.create` with `MAESTRO_*` constants
  (`MaestroPanel.startNewConversation`) — still valid; it dispatches `thread.create` with
  `creationSource: "web"`. Keep `runtimeMode: MAESTRO_RUNTIME_MODE`.
- "spawn" and "finder" dialogs send from the panel by writing the composer draft then starting a
  turn (`setComposerDraftPrompt(threadRef, text)` + `threadEnvironment.startTurn`) — still valid.

### E.8 Store

`apps/web/src/maestroStore.ts` (zustand + persist) needs no change beyond the import path of
`./components/maestro/maestro.logic` (exists). Keep `dockState: "collapsed"` default.

---

## 8. Part F — mobile port

Current mobile structure is v2-clean (`features/home/HomeRouteScreen.tsx`,
`features/threads/ThreadNavigationSidebar.tsx`, `features/threads/new-task-flow-provider.tsx`,
`features/showcase/ShowcaseCaptureCoordinator.tsx` all still exist). The v1 `src/maestro/*` files
survived but the merge reverted the hook variants they use — **and kept their tests**, which are the
spec:

```
apps/mobile/src/state/use-thread-selection.test.tsx        (expects useThreadSelectionForRef, resolveStickyThreadRef)
apps/mobile/src/state/use-thread-composer-state-for.test.tsx (expects useThreadComposerStateFor)
```

Verified drift (`cd apps/mobile && ../../node_modules/.bin/effect-tsgo tsrs --noEmit`; 32 errors, all
in `src/maestro/*` + those two tests, plus one pre-existing unrelated `index.ts(8,8)` about
`./src/features/observability/observe` — not ours):

| File:line                                                                        | Error                                                                | Fix                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MaestroHost.tsx:7`, `MaestroSheet.tsx:8-10`, `MaestroThreadSurface.tsx:14`      | `../components/AppText` / `AppSymbol` / `EmptyState` not found       | they moved to `components/ui/` (`src/components/ui/AppText.tsx`, `AppSymbol.tsx`, `EmptyState.tsx`); `EmptyState`'s props are unchanged                                                                                                                                           |
| `maestro-state.ts:2`                                                             | `effect/unstable/reactivity`                                         | module is `effect/reactivity` in this repo (every other mobile atom file)                                                                                                                                                                                                         |
| `maestro-state.ts:52,60`                                                         | `Atom.keepAlive` chain types broke because of the import above       | unchanged API after the import fix                                                                                                                                                                                                                                                |
| `maestro-badge.ts:25`                                                            | `EnvironmentThreadShell.session` is gone                             | use `thread.runtime?.status` (`ThreadRuntimeSummary.status`, `packages/client-runtime/src/state/models.ts:285-300`) — `isActiveShell` = `runtime?.status === "running" \|\| "starting" \|\| "preparing" \|\| "queued"`                                                            |
| `ensure-maestro.ts:3,4`                                                          | `MAESTRO_RUNTIME_MODE`, `MAESTRO_THREAD_TITLE` not exported          | A.1 (`export * from "./maestro.ts"` in contracts index)                                                                                                                                                                                                                           |
| `ensure-maestro.ts:27` (+`41,42`)                                                | `ensureMaestro` missing on `orchestrationEnvironment`                | A.5; the `unknown` results disappear with the typed command                                                                                                                                                                                                                       |
| `ensure-maestro.ts:62`                                                           | `buildModelOptions` now takes 4–5 args                               | `buildModelOptions(serverConfig, current, undefined, null)` (5th defaults false), or reuse the mobile new-task resolver in `features/threads/use-new-task-project-defaults.ts`                                                                                                    |
| `MaestroThreadSurface.tsx:7`                                                     | `requestOlderThreadTurns`, `threadHasOlderTurns` gone                | delete them: `ThreadDetailScreen` owns history paging now; the surface only passes props                                                                                                                                                                                          |
| `MaestroThreadSurface.tsx:8`                                                     | `@kcode/client-runtime/pending-requests` gone                        | the v0.1.14 surface is `@kcode/client-runtime/state/thread-requests` (`state/threadRequests.ts`: `PendingThreadRequests`, `ThreadPendingApproval`, `createChildThreadApprovalsAtom`); prefer deleting the manual approval block (see below)                                       |
| `MaestroThreadSurface.tsx:26,27`                                                 | `useThreadComposerStateFor`, `useThreadSelectionForRef` missing      | **implement them** (F.1) so the two surviving tests pass                                                                                                                                                                                                                          |
| `MaestroThreadSurface.tsx:66,90,91`                                              | `worktreePath` / `activities` on `{}`                                | consequence of the missing hooks; they return typed state once F.1 lands                                                                                                                                                                                                          |
| `MaestroThreadSurface.tsx:102,184,215`                                           | `ApprovalRequestId` vs `RuntimeRequestId`, `ApprovalResponder` shape | v2 unified approvals into runtime requests (`RuntimeRequestId`); `respondToApproval` takes a `RuntimeRequestId`. Simplest correct port: drop the surface's own approval plumbing and let `ThreadDetailScreen` render/handle pending runtime requests (it already does for routes) |
| `MaestroSheet.tsx:148`                                                           | `navigation.navigate("SettingsSheet")` overload                      | use the typed helper (`features/settings/settings-navigation.ts` `openSettings(...)`) as other screens do                                                                                                                                                                         |
| `use-thread-selection.test.tsx:38`, `use-thread-composer-state-for.test.tsx:119` | tests import missing hooks                                           | unchanged tests; F.1 makes them compile                                                                                                                                                                                                                                           |

### F.1 Re-add the ref-based hooks (the only real work)

The tests that shipped with v1 are the contract; make them pass.

- `apps/mobile/src/state/use-thread-selection.ts` — extract the body of
  `useResolvedThreadSelection(params)` (`:88`) into a function that takes
  `{ environmentId?: string; threadId?: string } | undefined`, and export:

```ts
export function resolveStickyThreadRef(input: {
  readonly previous: ScopedThreadRef | null;
  readonly requested: ScopedThreadRef | null;
}): ScopedThreadRef | null; // requested ?? previous

export function useThreadSelectionForRef(ref: ScopedThreadRef | null): ThreadSelectionState;
```

`useThreadSelection()` (`:211`) becomes `useResolvedThreadSelection(useRoute().params)` and stays
the route wrapper. Sticky behavior matters: a transient null ref must not blank the sheet.

- `apps/mobile/src/state/use-thread-composer-state.ts` — split
  `useThreadComposerState(input)` (`:230`) into
  `useThreadComposerStateForSelection(selection)` + the two wrappers
  `useThreadComposerState(input)` and
  `useThreadComposerStateFor(ref: ScopedThreadRef | null, input)`. The selection-scoped internals
  must read the passed selection's detail state, not the route's: `Option.getOrNull(
  selection.selectedThreadDetailState.data)` (that is exactly what v1's diff did, see
  `git show b6578bbe1a -- apps/mobile/src/state/use-thread-composer-state.ts`).

### F.2 Swap the ensure call

`apps/mobile/src/maestro/ensure-maestro.ts`: after A.5 and A.1 the only changes are the
`buildModelOptions` arity (see table). `useEnsureMaestro` keeps calling
`orchestrationEnvironment.ensureMaestro` with `{ environmentId, input }` and
`buildMaestroConversationCreateInput` stays valid (`thread.create` fields unchanged).

### F.3 Mount the FAB + sheet

- `apps/mobile/src/App.tsx`: restore v1's diff (`git show b6578bbe1a -- apps/mobile/src/App.tsx`) —
  `useNavigationContainerRef`, `routeEnvironmentId` state read from
  `navigationRef.getCurrentRoute()?.params`, `<MaestroHost requestedEnvironmentId={routeEnvironmentId}
  onOpen={openMaestro} />` beside the other app-level hosts, and `ref={navigationRef}` on
  `<Navigation>`. Verify the current file's host list (`ThreadArrangementHost`, `OverlayPortalHost`,
  …) so the new host sits with them.
- `apps/mobile/src/Stack.tsx`: restore v1's diff — import `MaestroSheet`, add `"MaestroSheet"` to
  `WORKSPACE_OVERLAY_ROUTES`, and register the screen in `RootStackConfig` **without** a `linking`
  path, using `FORM_SHEET_PRESENTATION_OPTIONS` with `sheetAllowedDetents: [0.62, 1]` on iOS and
  `presentation: "card"` on Android.

### F.4 Mobile search/list exclusion

Nothing to do in components if D.2 lands: `useProjects()`/`useVisibleThreadShells()` read the shared
atoms. Existing v1 filters in the four mobile files can stay or be deleted; prefer deleting so there
is one source of truth.

### F.5 Mobile chat surface

`MaestroThreadSurface` uses `ThreadDetailScreen` + `useThreadSelectionForRef` +
`useThreadComposerStateFor`. `ThreadDetailScreen`'s props are now explicit (it takes no route at all),
so the surface must pass them from the ref selection (`ThreadDetailScreen.tsx:241`):
`selectedThread`, `selectedThreadDetailRef`, `contentPresentation`, `screenTone`, `connectionError`,
`canOperateThread`, `environmentId`, plus the composer object from `useThreadComposerStateFor`.
v1's `projectThreadContentPresentation(...)` helper (still exported from
`features/threads/threadContentPresentation.ts`) builds `contentPresentation`. Compare with
`ThreadRouteScreen.tsx` (the route wrapper) — it is the exact template to copy.

---

## 9. Part G — delete / keep

**Delete outright**

```
apps/server/src/mcp/toolkits/maestro/tools.ts
apps/server/src/mcp/toolkits/maestro/handlers.ts
apps/server/src/mcp/toolkits/maestro/handlers.test.ts
apps/server/src/orchestration/Services/   (already gone; ensure no empty dir)
packages/client-runtime/src/operations/maestro.ts     (replaced by the atom)
apps/server/src/provider/MaestroInstructions.ts        (moved to provider-core)
```

(the v1 `MaestroService.ts` / `decider*` files are **already deleted** by the merge; `git status`
shows a clean tree, so do not "restore" them.)

**Keep & port**

```
packages/contracts/src/maestro.ts                       (extend, export from index)
apps/server/src/{maestro/MaestroService.ts}             (new)
apps/web/src/components/maestro/**                      (fix drift per E.1)
apps/web/src/maestroStore.ts
apps/mobile/src/maestro/**                              (fix drift per F)
```

**MCP registration**: `apps/server/src/mcp/McpHttpServer.ts` lists `layerTools` (`:1457`) — after
deleting the maestro toolkit there is nothing to change _if_ the toolkit was never registered
(verify: `grep -rn "toolkits/maestro" apps/server/src` returns no import, only the directory itself —
confirmed). If you keep `kcode_read_file` (B.4b), add `layerMaestroReadFileToolkit` to `layerTools`.

---

## 10. Verification plan

Run in this order. `vp` (vite-plus) is this repo's runner; run from the repo root so the workspace
config applies (per-package: `cd apps/server && vp test run <filters>`).

Note: `pnpm typecheck` only covers packages that declare a `typecheck` script — **`apps/web` and
`apps/server` do not**, so run their compiler directly:

```bash
# 0. Baseline first, so you can tell your errors from the tree's pre-existing ones
cd apps/web && ../../node_modules/.bin/effect-tsgo tsrs --noEmit   # 24 maestro errors + WelcomePage.tsx:154 today
cd apps/mobile && ../../node_modules/.bin/effect-tsgo tsrs --noEmit # 32 maestro-ish errors + index.ts:8 today
cd apps/server && ../../node_modules/.bin/effect-tsgo tsrs --noEmit # every error today (121) is in mcp/toolkits/maestro/{handlers,tools,handlers.test}.ts; deleting that directory should leave it clean
# 1. Types (fastest signal that the port is wired)
pnpm typecheck            # root script: vp run -r --cache typecheck (packages only)
# 2. Unit tests for the touched pure modules
vp test run apps/server/src/orchestration-v2/ProjectCommands.test.ts
vp test run apps/server/src/orchestration-v2/ThreadSearch.test.ts
vp test run apps/server/src/orchestration-v2/RuntimePolicy.test.ts
vp test run apps/server/src/orchestration-v2/runtimeLayer.test.ts
vp test run packages/provider-opencode/src/server/v2/adapter.test.ts
vp test run apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts
vp test run apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts
# 3. Web behaviour
vp test run apps/web/src/components/maestro apps/web/src/maestroStore.test.ts
vp test run apps/web/src/components/AppSidebarLayout.browser.test.tsx
vp test run apps/web/src/components/Sidebar.browser.test.tsx
# 4. Mobile (the two surviving spec tests for F.1, then the maestro sheet)
vp test run apps/mobile/src/state/use-thread-selection.test.tsx
vp test run apps/mobile/src/state/use-thread-composer-state-for.test.tsx
vp test run apps/mobile/src/maestro
# 5. Knock-on suites the shared schema/atoms touch
vp test run apps/server/src/orchestration-v2/legacy
vp test run apps/web/src/state
```

New tests to write:

1. `ProjectCommands.test.ts`: maestro meta/delete invariants (A.3).
2. `apps/server/src/maestro/MaestroService.test.ts`: creates once, second call returns the same
   thread, concurrent calls converge (Semaphore), deleted project fails loudly.
3. `RuntimePolicy.test.ts`: a `maestro`-project thread yields `agentRole: "maestro"` and
   `runtimeMode: "approval-required"` even when the thread row says `full-access`.
4. `ClaudeAdapterV2.test.ts`: maestro policy carries the `disallowedTools` list; non-maestro does not.
5. `CodexAdapterV2.test.ts`: maestro turn params carry `sandboxPolicy: { type: "readOnly" }` even
   under `full-access`.
6. `ThreadSearch.test.ts`: a message in a `maestro`-project thread is never returned.
7. `threadShell.test.ts` / `projectEntities.test.ts` (client-runtime): `visibleThreadShellsAtom`
   and `projectsAtom` omit maestro, point reads keep them.
8. Manual smoke (the v1 acceptance path): open the dock → ensure creates project + conversation →
   ask Maestro to build something in a new path → it calls `kcode_project_create` +
   `kcode_thread_launch(projectId=…)` → follow-up `kcode_thread_read`/`kcode_thread_wait` → a file
   appears only in the child's project, never in `${baseDir}/maestro`; `git -C ${baseDir}/maestro
   status` stays clean; sidebar shows no Maestro project/thread.

---

## 11. Risks and open questions

| #   | Risk / question                                                                                                                                                                                                                                           | Best guess                                                                                                                                                                                                                                                         | How to verify                                                                                                                                                                                                                                                                                                                                                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | **Cross-project spawn semantics drift.** `MaestroSpawnDialog` promised "a new absolute path creates the project"; `kcode_thread_launch` requires an existing project.                                                                                     | Two tool calls (`kcode_project_create` then `kcode_thread_launch`) is fine for v0.1.14-era models; the spawn dialog should create the project itself (it already has the path input) so the model only launches.                                                   | Run the smoke test with a _new_ path; watch the tool sequence in the run log. If the model stalls, add a fork `maestro_spawn` wrapper that does both in one call (still ~80 lines, reusing `ProjectService.create` + `ThreadLaunchService.launch`).                                                                                                                                   |
| R2  | **`agentRole` on a shared schema.** `ProviderAdapterV2RuntimePolicy` is encoded/decoded across replay fixtures (`testkit/*.integration.test.ts`).                                                                                                         | Optional field with `Schema.optional` is backward compatible; fixtures without it decode to `undefined`.                                                                                                                                                           | `vp test run apps/server/src/orchestration-v2/testkit` after the change.                                                                                                                                                                                                                                                                                                              |
| R3  | **Codex persona truncation.** `additionalContext` values are cut at 4 KB.                                                                                                                                                                                 | v1 prompt (~2 KB after rewrite) fits; keep it terse.                                                                                                                                                                                                               | Unit test asserts `Buffer.byteLength(value) <= 4000` for the runtime entry (there is already a constant + test helper in `CodexDeveloperInstructions.test.ts` — extend it).                                                                                                                                                                                                           |
| R4  | **OpenCode v2 permission action names.** KCode's own rules use `"shell"` and `"edit"`; v1's `MAESTRO_OPENCODE_TOOLS` used `bash/edit/write/patch/todowrite/webfetch`, which is the _old_ per-tool map.                                                    | Deny `shell` + `edit` covers bash + all file mutations (write/patch are edit-class). `webfetch` may be a separate action (`fetch`/`webfetch`).                                                                                                                     | Inspect the pinned OpenCode server's `/session` schema (`packages/provider-opencode/src/server/v2/OpenCode2Client.ts` types) or run one Maestro turn with the deny rules and ask it to `webfetch` — expect a permission denial.                                                                                                                                                       |
| R5  | **`kcode_thread_launch` from a chat-only thread.** `startsThreads` caps child modes at the caller's; Maestro is `approval-required`, so children default to `approval-required` — the v1 default too.                                                     | Works, but every child edit needs a user click.                                                                                                                                                                                                                    | Smoke test: the child writes a file only after approvals.                                                                                                                                                                                                                                                                                                                             |
| R6  | **Maestro conversations deletable** (deviation from v1).                                                                                                                                                                                                  | Allow; `ensureMaestro` recreates.                                                                                                                                                                                                                                  | Ensure test: delete all conversations → next `ensure` returns a new thread.                                                                                                                                                                                                                                                                                                           |
| R7  | **`planProjectCommand` has no access to the projection's `ProjectRow` for `maestro` before creation**, so the guard is id-only. That is fine because ids are reserved, but a user _could_ create a normal project with a path under `${baseDir}/maestro`. | Not a Maestro break; the path is only special by convention. Optionally reject `project.create` whose `workspaceRoot` is inside the maestro dir for non-maestro ids.                                                                                               | Add to `planProjectCommand` only if the acceptance test cares.                                                                                                                                                                                                                                                                                                                        |
| R8  | **Panel z-index/overlap** with `PanelLayoutControls` and the mobile FAB.                                                                                                                                                                                  | `--z-maestro: 47` + existing offsets.                                                                                                                                                                                                                              | Screenshot at 1280 and 820 px widths; check the pill does not sit on the right-panel toggle.                                                                                                                                                                                                                                                                                          |
| R9  | **`MaestroHeader`/dialogs built against 0.1.13 UI kit** (`DialogPopup`, `SelectPopup`, `MenuPopup` all still exported — verified).                                                                                                                        | No changes needed.                                                                                                                                                                                                                                                 | `pnpm typecheck` + `vp test run apps/web/src/components/maestro/MaestroSpawnDialog.test.tsx`.                                                                                                                                                                                                                                                                                         |
| R10 | **Search exclusion in `ThreadSearch` older-settled page** may be missed → a settled Maestro conversation appears in "older settled" shelves.                                                                                                              | Add the shared predicate to all four queries listed in D.1.                                                                                                                                                                                                        | `ThreadSearch.test.ts` case with a settled maestro thread.                                                                                                                                                                                                                                                                                                                            |
| R11 | **`ensureMaestro` returns a thread the client cannot yet read** (shell event not delivered yet) — panel shows "Starting Maestro…" until the snapshot lands.                                                                                               | Acceptable; the panel already renders a spinner for `threadRef === null`. Optionally have the RPC return the shell too (needs a bigger contract).                                                                                                                  | Manual: throttle the socket and open the panel.                                                                                                                                                                                                                                                                                                                                       |
| R12 | **`projectsAtom` filter breaks `waitForProject` flows.** `state/entities.ts` has `waitForProject(ref)` used by new-thread-link views; if a caller waits for the maestro project it will hang.                                                             | Only fork code would; nothing in the tree waits for `maestro` today.                                                                                                                                                                                               | `grep -rn "waitForProject\|waitForProjectRemoval" apps/web/src` — all call sites are user project flows.                                                                                                                                                                                                                                                                              |
| R13 | **Existing v1 Maestro data.** v2 does not copy v1 projects at cutover (asserted by `LegacyV1Cutover.integration.test.ts` — `legacyProjects` are unchanged). Old v1 Maestro threads are imported lazily by thread id only.                                 | `ensure` creates the `maestro` project fresh in the v2 DB; old conversations are effectively orphaned (not shown, not reachable). That is acceptable, and if the same project id is re-created, lazily imported v1 threads would land back in the panel's browser. | Check a dev machine that ran the v1 Maestro build: open the panel, confirm exactly one fresh conversation and no crash from a stale `threadRef` in `localStorage` (`maestroStore` persists `threadRefByEnvironment` — a stale ref renders “thread not found” until “new conversation”). Consider versioning the store key (`MAESTRO_DOCK_STORAGE_VERSION`) so a stale ref is dropped. |

---

## Appendix — verified anchors (current tree)

- Command union / transports: `packages/contracts/src/orchestrationV2.ts:3441` (`OrchestrationV2Command`),
  `:4369` (`OrchestrationV2ThreadLaunchInput`), `:4298` (`ORCHESTRATION_V2_WS_METHODS`), `:4973`
  (`OrchestrationV2RpcSchemas`); `packages/contracts/src/rpc.ts:514` (`WS_METHODS`), `:1786`
  (`WsProjectsMutateRpc`), `:2291` (`dispatchCommand`), `:2659` (`WsRpcGroup.make`).
- Project commands: `apps/server/src/orchestration-v2/ProjectCommands.ts:22,31,51,115`;
  `apps/server/src/project/ProjectService.ts:151-196` (shape), `:401` (`commit`), `:609` (`create`),
  `:756` (`bootstrap`), `:764` (`deleteChildThread`).
- Thread commands: `apps/server/src/orchestration-v2/ThreadManagementService.ts:432` (`dispatch`),
  `:494` (`listProjectThreads`); `ThreadLaunchService.ts:106-135,1949` (`launch`);
  `Orchestrator.ts:17106` (`thread.delete`), `:6377` (move/validation rejects);
  `ThreadDeletion.ts:17` (`planThreadDeletion`).
- Runtime policy: `apps/server/src/orchestration-v2/RuntimePolicy.ts:69-78,193,216`;
  `packages/provider-core/src/server/ProviderAdapter.ts:65-78` (policy),
  `:569-579` (`openSession` input), `:591-620` (`turn` input).
- MCP: `apps/server/src/mcp/McpSessionRegistry.ts:126-155` (capabilities on issue);
  `apps/server/src/orchestration-v2/ProviderSessionManager.ts:731-800` (prepare + capabilities);
  `apps/server/src/mcp/McpHttpServer.ts:1358` (`layerOrchestratorToolkit`), `:1457` (`layerTools`);
  `apps/server/src/mcp/McpInvocationContext.ts:24-28` (capability list), `:150-196` (scope),
  `:205` (`hiddenFromSubagents`); `apps/server/src/mcp/McpToolAccess.ts:152,169,184,233,288`.
- Orchestrator toolkit: `apps/server/src/mcp/toolkits/orchestrator/tools.ts:57` (deps),
  `:78-406` (tools); `handlers.ts:15-283`; `apps/server/src/mcp/OrchestratorMcpService.ts:209-266`
  (shape), `:3059` (`delegateTask`, project constraint at `:3080`), `:3492` (`createThreads`),
  `:3724` (`listThreads`).
- Project toolkit: `apps/server/src/mcp/toolkits/project/tools.ts:135` (`kcode_thread_launch`),
  `handlers.ts:231` (`startsThreads`).
- Search: `apps/server/src/orchestration-v2/ThreadSearch.ts:298-320` (`eligible` CTE), `:434-461`
  (service shape), `:536-549` (`titleCandidates`), `:551-580` (`olderSettledTitleCandidates`),
  `:582-597` (`olderSettledIds`); `ThreadFind.ts:299-321` (in-thread find, no change).
- Persona plumbing: `packages/provider-core/src/server/runtimeInstructions.ts:19-62`;
  `apps/server/src/provider/CodexDeveloperInstructions.ts:1-70`;
  `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:2861` (system prompt append),
  `:4030-4112` (query policy), `:4318` (policy key), `:14763` (tools/allowedTools plumbing),
  `:810` (`CLAUDE_READ_ONLY_ALLOWED_TOOLS`); `Adapters/CodexAdapterV2.ts:869-920` (mode defaults),
  `:968-1050` (turn params); `packages/provider-opencode/src/server/v2/adapter.ts:499-530`
  (`sessionRules`), `:4216` (`rulesFor`), `:5161` (session create with permissions);
  `packages/provider-acp/src/server/adapter.ts:11054` (runtime instructions per prompt).
- Client state: `packages/client-runtime/src/state/projectEntities.ts:91-134`;
  `state/threadShell.ts:800-868`; `state/orchestration.ts:40-130` (`createOrchestrationEnvironmentAtoms`);
  `apps/web/src/state/entities.ts:116,152,162`; `apps/web/src/state/environments.ts:43,71`;
  `apps/web/src/components/ChatView.tsx:473-511` (props), `:2071` (composer strip),
  `:3098` (shortcuts); `apps/web/src/shortcuts/dispatcher.ts:141`;
  `packages/contracts/src/keybindings.ts:58-128`; `packages/shared/src/keybindings.ts:59-120`;
  `apps/web/src/index.css:126,131,134`.
- Server wiring: `apps/server/src/orchestration-v2/runtimeLayer.ts:116,438-470`;
  `apps/server/src/ws.ts:1458` (`layerWsRpc`), `:2016` (`handlers` map), `:2031` (`dispatchCommand` handler), `:3240` (`projectsMutate`),
  `:3910` (`layer`);
  `apps/server/src/serverRuntimeStartup.ts:75-125` (`enqueueCommand`).
- Client thread model: `packages/client-runtime/src/state/models.ts:84` (`ThreadRunSummary`),
  `:204-220` (`EnvironmentThreadShell` fields incl. `latestRun`, `runtime`, `hasPendingApprovals`),
  `:285-300` (`shellRuntime` status incl. background-work parking).
- Web environment/provider plumbing: `apps/web/src/state/environments.ts:58` (`useEnvironmentProviders`),
  `apps/web/src/state/presentation.ts:26-30` (`environmentPresentations`),
  `apps/web/src/providerInstances.ts:147,190` (`applyProviderInstanceSettings`,
  `providerInstanceEntriesFor`); `apps/web/src/components/chat/runtimeModeConfig.ts:16-18`
  (`label: string | Msg`), `apps/web/src/components/ComposerContextPermissions.tsx:57` (`messages(...)` idiom).
- Mobile: `apps/mobile/src/App.tsx` (hosts), `apps/mobile/src/Stack.tsx:239` (overlay routes),
  `apps/mobile/src/components/ui/{AppText,AppSymbol,EmptyState}.tsx` (moved from `components/`),
  `apps/mobile/src/lib/modelOptions.ts:308,344` (`resolveNewTaskModelSelection`, `buildModelOptions`
  arity), `apps/mobile/src/state/threadRequests.ts` (`PendingThreadRequests`);
  `apps/mobile/src/state/use-thread-selection.ts:88,211`;
  `apps/mobile/src/state/use-thread-composer-state.ts:230`;
  `apps/mobile/src/maestro/*` (surviving panels); v1 mount diffs: `git show b6578bbe1a -- apps/mobile/src/App.tsx apps/mobile/src/Stack.tsx`.
