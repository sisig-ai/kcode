import {
  isCoordinatorProjectId,
  isRuntimeModeAbove,
  MAESTRO_AGENT_ROLE,
  MAESTRO_PROJECT_ID,
  MAESTRO_RUNTIME_MODE,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  SUITE_AGENT_ROLE,
  SUITES_PROJECT_ID,
  ThreadId,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GlobalSkillService from "../globalSkills/GlobalSkillService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import { buildSuiteBlock } from "@kcode/provider-core/server/runtimeInstructions";
import { resolveThreadAdvisor, type ThreadAdvisorResolution } from "@kcode/shared/advisor";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { projectKnowledgeEligible } from "../projectKnowledge/eligibility.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly includeWorkspace?: boolean;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "kcode/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  // Coordinator chats have no mode choice and must run full access; adapters keep them chat-only.
  if (isCoordinatorProjectId(thread.projectId)) return Effect.void;
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
  | ManagedProjectFolders.ManagedProjectFolders
  | AgentSourceControlEnvironment.AgentSourceControlEnvironment
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const agentEnvironment = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const { managedPolicy } = serverSettings;
    const resolveMaestroInstructions = serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.maestroInstructions.trim()),
      // Unreadable settings only cost the user's instructions, never the Maestro thread.
      Effect.orElseSucceed(() => ""),
    );
    /**
     * A Suite agent's standing text is its own Suite's title, goal and instructions. It comes from an optional
     * lookup, not a layer dependency: SuiteService needs ThreadManagementService, which needs the
     * orchestrator, which needs this layer.
     */
    const resolveSuiteInstructions = (threadId: ThreadId) =>
      Effect.serviceOption(SuiteService.SuiteService).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(""),
            onSome: (suites) =>
              suites.suiteOfCoordinator(threadId).pipe(
                Effect.map(
                  Option.match({
                    onNone: () => "",
                    onSome: (suite) => buildSuiteBlock(suite),
                  }),
                ),
              ),
          }),
        ),
        // A Suite row that cannot be read only costs this text, never the turn.
        Effect.orElseSucceed(() => ""),
      );
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    /**
     * The user's Agent Instructions apply to every thread. Read per resolve, so an edit reaches the
     * next turn or session without a restart. It is an optional lookup like the Suite one: settings
     * storage must never make a turn fail.
     */
    const resolveAgentInstructions = Effect.serviceOption(
      GlobalSkillService.GlobalSkillService,
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed({ content: "", replaceGlobal: false }),
          onSome: (skills) => skills.agentInstructions(),
        }),
      ),
      Effect.map((instructions) => ({
        content: instructions.content.trim(),
        replaceGlobal: instructions.replaceGlobal,
      })),
      Effect.orElseSucceed(() => ({ content: "", replaceGlobal: false })),
    );
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        const policy = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        };
        if (input.includeWorkspace === false)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make(policy);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const workspace = yield* workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        // A coordinator chat's persona also carries the text it orchestrates with.
        const maestroInstructions =
          input.thread.projectId === MAESTRO_PROJECT_ID
            ? yield* resolveMaestroInstructions
            : input.thread.projectId === SUITES_PROJECT_ID
              ? yield* resolveSuiteInstructions(input.thread.id)
              : "";
        const agentInstructions = yield* resolveAgentInstructions;
        const advisor = yield* Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings;
          const instances = yield* providerInstances.listInstances;
          const snapshots = yield* Effect.forEach(
            instances,
            (instance) => instance.snapshot.getSnapshot,
          );
          return resolveThreadAdvisor({
            thread: { advisor: input.thread.advisor, modelSelection: input.modelSelection },
            settings: { advisor: settings.advisor },
            providers: snapshots,
          });
        }).pipe(
          Effect.orElseSucceed((): ThreadAdvisorResolution => ({
            active: false,
            reason: "unavailable",
          })),
        );
        const projectKnowledge =
          input.thread.projectId === MAESTRO_PROJECT_ID
            ? yield* serverSettings.getSettings.pipe(
                Effect.map((settings) => settings.projectKnowledge.enabled),
                Effect.orElseSucceed(() => false),
              )
            : yield* projectKnowledgeEligible(input.thread.projectId).pipe(
                Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
                Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, managedFolders),
              );
        // A GitHub token set on the provider instance itself names who that agent is.
        const instanceSetsToken = yield* serverSettings.getSettings.pipe(
          Effect.map((settings) =>
            (settings.providerInstances[input.modelSelection.instanceId]?.environment ?? []).some(
              (variable) => variable.name === "GH_TOKEN" || variable.name === "GITHUB_TOKEN",
            ),
          ),
          Effect.orElseSucceed(() => false),
        );
        const environment = instanceSetsToken ? {} : yield* agentEnvironment.forCheckout(cwd);
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          runtimeMode: isCoordinatorProjectId(input.thread.projectId)
            ? MAESTRO_RUNTIME_MODE
            : providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(agentInstructions.content === ""
            ? {}
            : { agentInstructions: agentInstructions.content }),
          ...(agentInstructions.replaceGlobal ? { replaceGlobalAgentInstructions: true } : {}),
          ...(advisor.active
            ? { advisor: { displayName: advisor.displayName, maxUses: advisor.maxUses } }
            : {}),
          ...(projectKnowledge ? { projectKnowledge: true } : {}),
          // A coordinator orchestrates only; adapters restrict tools and add the persona from this flag.
          ...(isCoordinatorProjectId(input.thread.projectId)
            ? {
                agentRole:
                  input.thread.projectId === SUITES_PROJECT_ID
                    ? SUITE_AGENT_ROLE
                    : MAESTRO_AGENT_ROLE,
                ...(maestroInstructions === "" ? {} : { maestroInstructions }),
              }
            : {}),
          ...(Object.keys(environment).length === 0 ? {} : { environment }),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
