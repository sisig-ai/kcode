/**
 * What the memory tools need from a Suite's storage: `SuiteService` for a Suite that lives here,
 * and `SuiteMirror` for a member thread whose Suite lives on a linked machine.
 */
import {
  type MaestroMemoryKind,
  OrchestratorMcpFailure,
  type Suite,
  type SuiteCommitment,
  type SuiteMemoryEntry,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertOwnSuiteRef, suiteFailure, suiteForCall } from "../suite/access.ts";

export interface SuiteMemoryStore {
  /** The home Suite id when the Suite lives here; absent for a mirrored copy. */
  readonly homeSuiteId?: string | undefined;
  readonly read: (query?: string) => Effect.Effect<
    {
      readonly suite: { readonly title: string; readonly goal: string };
      readonly entries: ReadonlyArray<SuiteMemoryEntry>;
    },
    OrchestratorMcpFailure
  >;
  readonly write: (input: {
    readonly key: string;
    readonly text: string;
    readonly kind?: MaestroMemoryKind;
  }) => Effect.Effect<
    { readonly entry: SuiteMemoryEntry; readonly total: number; readonly proposalFor?: string },
    OrchestratorMcpFailure
  >;
  readonly forget: (
    key: string,
  ) => Effect.Effect<{ readonly removed: boolean; readonly total: number }, OrchestratorMcpFailure>;
  /** The Suite's open commitments, for its agent's brief; absent for a member thread. */
  readonly openCommitments?: Effect.Effect<ReadonlyArray<SuiteCommitment>, OrchestratorMcpFailure>;
}

const NO_SUITE = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This tool is only available to threads in a Suite.",
});

export const memoryStoreOfCaller = Effect.fn("suite.memoryStoreOfCaller")(function* (ref?: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  const suites = yield* SuiteService.SuiteService;
  const mirrors = yield* SuiteMirror.SuiteMirror;

  if (threadId !== undefined) {
    const home: Option.Option<{ readonly suite: Suite; readonly agent: boolean }> = yield* suites
      .suiteOfThread({ threadId })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(home)) {
      const { suite, agent } = home.value;
      yield* assertOwnSuiteRef(ref, suite.id);
      return {
        store: {
          homeSuiteId: suite.id,
          read: (query) =>
            suites
              .readMemories({ suiteId: suite.id, ...(query === undefined ? {} : { query }) })
              .pipe(
                Effect.map((entries) => ({
                  suite: { title: suite.title, goal: suite.goal },
                  entries,
                })),
                Effect.mapError(suiteFailure),
              ),
          write: (input) =>
            suites
              .writeMemory({ suiteId: suite.id, ...input, threadId })
              .pipe(Effect.mapError(suiteFailure)),
          forget: (key) =>
            suites
              .forgetMemory({ suiteId: suite.id, key, threadId })
              .pipe(Effect.mapError(suiteFailure)),
          ...(agent
            ? {
                openCommitments: suites
                  .listCommitments({ suiteId: suite.id })
                  .pipe(Effect.mapError(suiteFailure)),
              }
            : {}),
        } satisfies SuiteMemoryStore as SuiteMemoryStore,
      };
    }

    // The Suite lives on another machine, so this one reads and writes the copy mirrored here.
    const mirrored = yield* mirrors
      .suiteOfThread(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none<SuiteMirror.SuiteMirrorHome>()));
    if (Option.isSome(mirrored)) {
      const mirror = mirrored.value;
      yield* assertOwnSuiteRef(ref, mirror.suiteId);
      return {
        store: {
          read: (query) =>
            mirrors
              .readMemories({ home: mirror, ...(query === undefined ? {} : { query }) })
              .pipe(Effect.mapError(suiteFailure)),
          write: (input) =>
            mirrors
              .writeMemory({ home: mirror, ...input, threadId })
              .pipe(Effect.mapError(suiteFailure)),
          forget: (key) =>
            mirrors
              .forgetMemory({ home: mirror, key, threadId })
              .pipe(Effect.mapError(suiteFailure)),
        } satisfies SuiteMemoryStore as SuiteMemoryStore,
      };
    }

    return yield* NO_SUITE;
  }

  // An outside control client has no thread: it names the Suite and writes under its own authority.
  if (!McpInvocationContext.externalControlClient(scope)) return yield* NO_SUITE;
  const { suite } = yield* suiteForCall(ref);
  const origin = scope.client?.authority === "delegated" ? "owner" : "member";
  return {
    store: {
      homeSuiteId: suite.id,
      read: (query) =>
        suites.readMemories({ suiteId: suite.id, ...(query === undefined ? {} : { query }) }).pipe(
          Effect.map((entries) => ({
            suite: { title: suite.title, goal: suite.goal },
            entries,
          })),
          Effect.mapError(suiteFailure),
        ),
      write: (input) =>
        suites
          .writeMemory({ suiteId: suite.id, ...input, origin })
          .pipe(Effect.mapError(suiteFailure)),
      forget: (key) =>
        suites.forgetMemory({ suiteId: suite.id, key, origin }).pipe(Effect.mapError(suiteFailure)),
      openCommitments: suites
        .listCommitments({ suiteId: suite.id })
        .pipe(Effect.mapError(suiteFailure)),
    } satisfies SuiteMemoryStore,
  };
});
