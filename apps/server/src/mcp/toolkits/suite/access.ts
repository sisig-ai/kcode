import { OrchestratorMcpFailure, type Suite, type SuiteId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

type SuiteThreadMembership = {
  readonly suite: Suite;
  readonly agent: boolean;
};

/** These tools belong to no Suite a failure could name, so every error is a plain sentence. */
export const suiteFailure = (
  error:
    | SuiteService.SuiteInputError
    | SuiteService.SuiteNotFoundError
    | SuiteService.SuiteStoreError
    | SuiteService.SuiteReadOnlyError
    | SuiteService.SuiteArtifactConflictError
    | SuiteMirror.SuiteMirrorStoreError,
): OrchestratorMcpFailure => {
  switch (error._tag) {
    case "SuiteInputError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.reason });
    case "SuiteNotFoundError":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "That Suite no longer exists.",
      });
    case "SuiteReadOnlyError":
      // A standby copy of the Suite: the message names the machine that owns it.
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "SuiteArtifactConflictError":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `The artifact changed (now revision ${error.currentRevision}). Read it again, merge, then write with expectedRevision ${error.currentRevision}.`,
      });
    case "SuiteMirrorStoreError":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          error.operation === "memory"
            ? "This machine's copy of the Suite failed to read or write its memory."
            : error.operation === "kanban"
              ? "This machine's copy of the Suite failed to read or write its Kanban."
              : `This machine's copy of the Suite failed to ${error.operation}.`,
      });
    case "SuiteStoreError":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `The Suite store failed to ${error.operation}.`,
      });
  }
};

// The Suite is always the calling thread's own: never a tool input, never the cached scope flag.
const suiteOfCaller = Effect.fnUntraced(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const suites = yield* SuiteService.SuiteService;
  const threadId = scope.thread?.threadId;
  if (threadId === undefined) return Option.none<SuiteThreadMembership>();
  return yield* suites
    .suiteOfThread({ threadId })
    .pipe(Effect.orElseSucceed(() => Option.none<SuiteThreadMembership>()));
});

/** The caller's own Suite, for a tool only the Suite's agent may use. */
export const suiteAgentOnly = Effect.fnUntraced(function* () {
  const found = yield* suiteOfCaller();
  if (Option.isNone(found) || !found.value.agent) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This tool is only available to a Suite agent.",
    });
  }
  return found.value.suite;
});

const NO_SUITE = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This tool is only available to threads in a Suite.",
});
const wrongSuite = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "A Suite thread can only use its own Suite; omit suite.",
});
const missingSuiteRef = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Pass suite: the Suite's slug, e.g. project-kcode.",
});

interface SuiteForCall {
  readonly suite: Suite;
  readonly agent: boolean;
  /** True when an outside control client named the Suite; no thread acts for it here. */
  readonly external: boolean;
}

/**
 * The Suite a tool call works on. Inside a thread it is that thread's own Suite, and a `suite` ref
 * may only repeat it. An outside control client has no thread, so it must name the Suite by slug,
 * old slug, or id.
 */
export const suiteForCall = Effect.fn("suite.suiteForCall")(function* (ref?: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const suites = yield* SuiteService.SuiteService;
  if (scope.thread !== undefined) {
    const found = yield* suiteOfCaller();
    if (Option.isNone(found)) return yield* NO_SUITE;
    const membership = found.value;
    if (ref !== undefined) {
      const resolved = yield* suites.resolveSuite(ref).pipe(Effect.orElseSucceed(() => undefined));
      if (resolved === undefined || resolved.id !== membership.suite.id) return yield* wrongSuite;
    }
    return {
      suite: membership.suite,
      agent: membership.agent,
      external: false,
    } satisfies SuiteForCall;
  }
  if (!McpInvocationContext.externalControlClient(scope)) return yield* NO_SUITE;
  if (ref === undefined) return yield* missingSuiteRef;
  const suite = yield* suites.resolveSuite(ref).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No Suite matches "${ref}".`,
        }),
    ),
  );
  return { suite, agent: false, external: true } satisfies SuiteForCall;
});

/** `suiteAgentOnly` for a thread, or any Suite an outside control client names. */
export const suiteAgentOrExternal = Effect.fnUntraced(function* (ref?: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    const { suite } = yield* suiteForCall(ref);
    return suite;
  }
  const found = yield* suiteOfCaller();
  if (Option.isNone(found) || !found.value.agent) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This tool is only available to a Suite agent.",
    });
  }
  if (ref !== undefined) {
    const suites = yield* SuiteService.SuiteService;
    const resolved = yield* suites.resolveSuite(ref).pipe(Effect.orElseSucceed(() => undefined));
    if (resolved === undefined || resolved.id !== found.value.suite.id) return yield* wrongSuite;
  }
  return found.value.suite;
});

/** A thread may name only its own Suite; an unresolved or different ref is a refusal. */
export const assertOwnSuiteRef = (
  ref: string | undefined,
  suiteId: SuiteId,
): Effect.Effect<void, OrchestratorMcpFailure, SuiteService.SuiteService> =>
  ref === undefined
    ? Effect.void
    : Effect.gen(function* () {
        const suites = yield* SuiteService.SuiteService;
        const resolved = yield* suites
          .resolveSuite(ref)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (resolved === undefined || resolved.id !== suiteId) return yield* wrongSuite;
      });
