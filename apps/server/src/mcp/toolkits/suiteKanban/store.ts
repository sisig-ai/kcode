/**
 * Who a Kanban tool call acts as, and which Suite it works on, resolved like the wiki tools:
 * the calling thread's own Suite, Maestro's named Suite (or every Suite, for the list tool
 * only), or an outside client's named Suite.
 */
import { OrchestratorMcpFailure, type Suite, type SuiteId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { KANBAN_NOT_SHARED } from "../../../kanban/KanbanMirror.ts";
import type { KanbanActor } from "../../../kanban/SuiteKanban.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertOwnSuiteRef, suiteFailure, suiteForCall } from "../suite/access.ts";

export { KANBAN_NOT_SHARED };

export interface KanbanSuiteRef {
  readonly id: SuiteId;
  readonly slug: string;
  readonly title: string;
}

export interface KanbanCaller {
  /** The one Suite this call works on; null only when Maestro lists every Suite. */
  readonly suite: KanbanSuiteRef | null;
  readonly actor: KanbanActor;
  readonly allSuites: boolean;
  readonly mirror?: SuiteMirror.SuiteMirrorHome;
}

export const MISSING_SUITE_REF = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Pass suite: the Suite's slug, e.g. project-kcode.",
});

const NO_SUITE = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This tool is only available to threads in a Suite.",
});

const notShared = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: KANBAN_NOT_SHARED,
});

const noSuiteWithRef = (ref: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `No Suite matches "${ref}".`,
  });

export const kanbanStoreOfCaller = Effect.fn("suite.kanbanStoreOfCaller")(function* (
  ref?: string,
  options?: { readonly allowAllSuites?: boolean },
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  const suites = yield* SuiteService.SuiteService;
  const mirrors = yield* SuiteMirror.SuiteMirror;

  const ofSuite = (suite: Suite, actor: KanbanActor): KanbanCaller => ({
    suite: { id: suite.id, slug: suite.slug, title: suite.title },
    actor,
    allSuites: false,
  });

  if (threadId !== undefined) {
    const home: Option.Option<{ readonly suite: Suite; readonly agent: boolean }> = yield* suites
      .suiteOfThread({ threadId })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(home)) {
      yield* assertOwnSuiteRef(ref, home.value.suite.id);
      return ofSuite(home.value.suite, {
        role: home.value.agent ? "coordinator" : "member",
        threadId,
      });
    }

    // The Suite lives on another machine: this machine works on its mirrored copy and outbox.
    const mirrored = yield* mirrors
      .suiteOfThread(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none<SuiteMirror.SuiteMirrorHome>()));
    if (Option.isSome(mirrored)) {
      const home = mirrored.value;
      yield* assertOwnSuiteRef(ref, home.suiteId);
      const isShared = yield* mirrors.kanban.shared(home).pipe(Effect.mapError(suiteFailure));
      if (!isShared) return yield* notShared;
      return {
        suite: { id: home.suiteId, slug: "", title: home.suiteTitle },
        actor: { role: "member", threadId },
        allSuites: false,
        mirror: home,
      } satisfies KanbanCaller;
    }

    // Maestro is in no Suite: with a ref it works on that one Suite; without one only the
    // list tool may cover every Suite stored on this machine.
    if (scope.maestro === true) {
      const actor: KanbanActor = { role: "maestro", threadId };
      if (ref !== undefined) {
        const suite = yield* suites
          .resolveSuite(ref)
          .pipe(Effect.mapError(() => noSuiteWithRef(ref)));
        if (suite.archivedAt !== null) return yield* noSuiteWithRef(ref);
        return ofSuite(suite, actor);
      }
      if (options?.allowAllSuites !== true) return yield* MISSING_SUITE_REF;
      return { suite: null, actor, allSuites: true } satisfies KanbanCaller;
    }

    return yield* NO_SUITE;
  }

  // An outside control client has no thread: it names the Suite and acts without one.
  if (!McpInvocationContext.externalControlClient(scope)) return yield* NO_SUITE;
  const { suite } = yield* suiteForCall(ref);
  return ofSuite(suite, { role: "external", threadId: null });
});
