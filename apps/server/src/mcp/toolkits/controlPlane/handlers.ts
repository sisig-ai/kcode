import {
  MAESTRO_PROJECT_ID,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type Suite,
  type SuiteCommitment,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as MaestroService from "../../../maestro/MaestroService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { suiteFailure } from "../suite/access.ts";
import { statusesOf, summaryOf, type SuiteStatus } from "../maestroSuites/handlers.ts";
import {
  ControlPlaneToolkit,
  type ControlPlaneSuiteSummary,
  type FleetStatusInput,
  type FleetStatusResult,
  type MaestroSendInput,
  type MaestroStatusResult,
  type SuiteCreateInput,
  type SuiteGetInput,
  type SuiteGetResult,
  type SuiteListInput,
  type SuiteListResult,
  type SuiteSendInput,
  type SuiteUpdateInput,
} from "./tools.ts";

const CLOSED_COMMITMENT_STATES: ReadonlySet<SuiteCommitment["state"]> = new Set([
  "done",
  "dropped",
]);

/** These tools belong to no thread a failure could name, so every error is a plain sentence. */
const maestroFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not prepare the Maestro conversation.",
  });

const notExternal = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "This tool is only for an outside control client, not a KCode thread. Threads use kcode_thread_* tools.",
  });

const noMaestroConversation = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Maestro has no conversation yet. Send it a message with maestro_send to start one.",
  });

/**
 * The control plane acts for an outside orchestrator, never as a thread. Discovery already hides
 * these tools from threads; this is the check the call must pass.
 */
const requireExternalControl = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!McpInvocationContext.externalControlClient(scope)) return yield* notExternal();
  return scope;
});

/**
 * Messaging a coordinator starts work at the coordinator's own mode, which is full access, so a
 * narrower client could otherwise widen what it can do.
 */
const requireFullAccessClient = Effect.gen(function* () {
  const scope = yield* requireExternalControl;
  if (scope.client?.access !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Messaging a coordinator needs a full-access client, because coordinators run at full access.",
    });
  }
  return scope;
});

const controlPlaneSummary = (suite: Suite, status: SuiteStatus): ControlPlaneSuiteSummary => ({
  ...summaryOf(suite, status),
  slug: suite.slug,
  needsYou: suite.needsYou.length,
});

const isOpenCommitment = (commitment: SuiteCommitment) =>
  !CLOSED_COMMITMENT_STATES.has(commitment.state);

const statusOfShell = (shell: OrchestrationV2ThreadShell) =>
  shell.pendingRuntimeRequest !== null ? "waiting" : (shell.activityRunStatus ?? shell.status);

const lastActivityOf = (shell: OrchestrationV2ThreadShell | null) =>
  shell === null ? null : DateTime.formatIso(shell.updatedAt);

const latestMaestroConversation = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const snapshot = yield* threads
    .getShellSnapshot({ location: "active", projectId: MAESTRO_PROJECT_ID })
    .pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not read the Maestro conversation.",
          }),
      ),
    );
  return Option.getOrNull(MaestroService.latestConversationOf(snapshot.threads));
});

const coordinatorShellsOf = Effect.fnUntraced(function* (listed: ReadonlyArray<Suite>) {
  if (listed.length === 0) return new Map<string, OrchestrationV2ThreadShell>();
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const snapshot = yield* threads
    .getShellSnapshot({ threadIds: listed.map((suite) => suite.coordinatorThreadId) })
    .pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not read the Suites' chats for their status.",
          }),
      ),
    );
  return new Map(snapshot.threads.map((shell) => [String(shell.id), shell] as const));
});

/**
 * A Suite a control-plane call names. Phase 1 is local-only, so a `<environment>/<suite>` ref is a
 * refusal rather than a guess. A miss lists up to ten valid slugs.
 */
const resolveSuiteRef = Effect.fn("controlPlane.resolveSuiteRef")(function* (ref: string) {
  if (ref.includes("/")) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Cross-environment Suite addressing is not supported yet.",
    });
  }
  const suites = yield* SuiteService.SuiteService;
  return yield* suites.resolveSuite(ref).pipe(
    Effect.catchTags({
      SuiteNotFoundError: () =>
        suites.list.pipe(
          Effect.orElseSucceed(() => []),
          Effect.flatMap((all) => {
            const slugs = all
              .slice(0, 10)
              .map((suite) => suite.slug)
              .filter((slug) => slug.length > 0);
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `No Suite matches "${ref}". Known slugs: ${slugs.length === 0 ? "none" : slugs.join(", ")}.`,
              }),
            );
          }),
        ),
      SuiteStoreError: (error) => Effect.fail(suiteFailure(error)),
    }),
  );
});

export const layer = McpToolAccess.toLayer(ControlPlaneToolkit, {
  kcode_fleet_status: McpToolAccess.reads((input: FleetStatusInput) =>
    Effect.gen(function* () {
      const scope = yield* requireExternalControl;
      const suites = yield* SuiteService.SuiteService;
      const listed = (yield* suites.list.pipe(Effect.mapError(suiteFailure))).filter(
        (suite) => input.includeArchived === true || suite.archivedAt === null,
      );
      const statuses = yield* statusesOf(listed);
      const shells = yield* coordinatorShellsOf(listed);
      const maestro = yield* latestMaestroConversation;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const links = yield* forwarding.links(scope).pipe(Effect.orElseSucceed(() => null));
      return {
        maestro: {
          threadId: maestro?.id ?? null,
          status: maestro === null ? null : statusOfShell(maestro),
          lastActivityAt: lastActivityOf(maestro),
        },
        suites: listed.map((suite) => {
          const shell = shells.get(String(suite.coordinatorThreadId)) ?? null;
          return {
            slug: suite.slug,
            title: suite.title,
            goal: suite.goal,
            archived: suite.archivedAt !== null,
            status: shell === null ? ("idle" as const) : statusOfShell(shell),
            needsYou: suite.needsYou.length,
            openCommitments: statuses.get(suite.id)?.openCommitments ?? 0,
            lastActivityAt: lastActivityOf(shell),
          };
        }),
        environments:
          links === null
            ? []
            : links.links.map((link) => ({
                environmentId: link.environmentId,
                label: link.label,
                reachable: link.status === "reachable",
              })),
      } satisfies FleetStatusResult;
    }),
  ),
  maestro_status: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      yield* requireExternalControl;
      const maestro = yield* latestMaestroConversation;
      return {
        threadId: maestro?.id ?? null,
        title: maestro?.title ?? null,
        status: maestro === null ? null : statusOfShell(maestro),
        lastActivityAt: lastActivityOf(maestro),
      } satisfies MaestroStatusResult;
    }),
  ),
  maestro_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* requireExternalControl;
      const maestro = yield* MaestroService.MaestroService;
      const latest = yield* maestro.latestThreadId.pipe(Effect.mapError(maestroFailure));
      if (Option.isNone(latest)) return yield* noMaestroConversation();
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, { ...input, threadId: latest.value });
    }),
  ),
  maestro_send: McpToolAccess.writes((input: MaestroSendInput) =>
    Effect.gen(function* () {
      const scope = yield* requireFullAccessClient;
      const maestro = yield* MaestroService.MaestroService;
      const conversation = yield* maestro.ensure().pipe(Effect.mapError(maestroFailure));
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.sendToThread(scope, {
        threadId: conversation.threadId,
        message: input.message,
      });
    }),
  ),
  maestro_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* requireExternalControl;
      const maestro = yield* MaestroService.MaestroService;
      const latest = yield* maestro.latestThreadId.pipe(Effect.mapError(maestroFailure));
      if (Option.isNone(latest)) return yield* noMaestroConversation();
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, { ...input, threadId: latest.value });
    }),
  ),
  suite_list: McpToolAccess.reads((input: SuiteListInput) =>
    Effect.gen(function* () {
      yield* requireExternalControl;
      const suites = yield* SuiteService.SuiteService;
      const listed = (yield* suites.list.pipe(Effect.mapError(suiteFailure))).filter(
        (suite) => input.includeArchived === true || suite.archivedAt === null,
      );
      const statuses = yield* statusesOf(listed);
      return {
        suites: listed.map((suite) => controlPlaneSummary(suite, statuses.get(suite.id)!)),
      } satisfies SuiteListResult;
    }),
  ),
  suite_get: McpToolAccess.reads((input: SuiteGetInput) =>
    Effect.gen(function* () {
      yield* requireExternalControl;
      const suite = yield* resolveSuiteRef(input.suite);
      const statuses = yield* statusesOf([suite]);
      return {
        suite: controlPlaneSummary(suite, statuses.get(suite.id)!),
        instructions: suite.instructions,
        members: [...suite.members],
        artifactNames: suite.artifacts.map((artifact) => artifact.name),
        needsYou: [...suite.needsYou],
        openCommitments: suite.commitments.filter(isOpenCommitment),
        coordinatorThreadId: suite.coordinatorThreadId,
      } satisfies SuiteGetResult;
    }),
  ),
  suite_create: McpToolAccess.writes((input: SuiteCreateInput) =>
    Effect.gen(function* () {
      yield* requireExternalControl;
      const suites = yield* SuiteService.SuiteService;
      const created = yield* suites
        .create({
          title: input.title,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
        })
        .pipe(Effect.mapError(suiteFailure));
      const withSlug =
        input.slug === undefined
          ? created
          : yield* suites
              .update({ suiteId: created.id, slug: input.slug })
              .pipe(Effect.mapError(suiteFailure));
      const statuses = yield* statusesOf([withSlug]);
      return controlPlaneSummary(withSlug, statuses.get(withSlug.id)!);
    }),
  ),
  suite_update: McpToolAccess.writes((input: SuiteUpdateInput) =>
    Effect.gen(function* () {
      yield* requireExternalControl;
      const suite = yield* resolveSuiteRef(input.suite);
      const suites = yield* SuiteService.SuiteService;
      const updated = yield* suites
        .update({
          suiteId: suite.id,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
          ...(input.slug === undefined ? {} : { slug: input.slug }),
          ...(input.archived === undefined ? {} : { archived: input.archived }),
          ...(input.paused === undefined ? {} : { autonomy: { paused: input.paused } }),
        })
        .pipe(Effect.mapError(suiteFailure));
      const statuses = yield* statusesOf([updated]);
      return controlPlaneSummary(updated, statuses.get(updated.id)!);
    }),
  ),
  suite_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* requireExternalControl;
      const { suite: ref, ...readInput } = input;
      const suite = yield* resolveSuiteRef(ref);
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, {
        ...readInput,
        threadId: suite.coordinatorThreadId,
      });
    }),
  ),
  suite_send: McpToolAccess.writes((input: SuiteSendInput) =>
    Effect.gen(function* () {
      const scope = yield* requireFullAccessClient;
      const suite = yield* resolveSuiteRef(input.suite);
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.sendToThread(scope, {
        threadId: suite.coordinatorThreadId,
        message: input.message,
      });
    }),
  ),
  suite_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* requireExternalControl;
      const { suite: ref, ...waitInput } = input;
      const suite = yield* resolveSuiteRef(ref);
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, {
        ...waitInput,
        threadId: suite.coordinatorThreadId,
      });
    }),
  ),
});
