/**
 * What the artifact tools need from a Suite's storage: `SuiteService` for a Suite that lives here,
 * and `SuiteMirror` for a member thread whose Suite lives on a linked machine.
 */
import {
  OrchestratorMcpFailure,
  type Suite,
  type SuiteArtifact,
  type SuiteArtifactSummary,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertOwnSuiteRef, suiteFailure, suiteForCall } from "../suite/access.ts";

export interface SuiteArtifactStore {
  /** The home Suite id when the Suite lives here; absent for a mirrored copy. */
  readonly homeSuiteId?: string | undefined;
  readonly list: () => Effect.Effect<ReadonlyArray<SuiteArtifactSummary>, OrchestratorMcpFailure>;
  /** The artifact, or none when no artifact has that name. */
  readonly read: (
    name: string,
  ) => Effect.Effect<Option.Option<SuiteArtifact>, OrchestratorMcpFailure>;
  readonly write: (input: {
    readonly name: string;
    readonly content: string;
    readonly expectedRevision?: number;
  }) => Effect.Effect<SuiteArtifactSummary, OrchestratorMcpFailure>;
  readonly delete: (
    name: string,
  ) => Effect.Effect<{ readonly removed: boolean }, OrchestratorMcpFailure>;
}

const summaryOf = ({ content: _content, ...summary }: SuiteArtifact): SuiteArtifactSummary =>
  summary;

/** A search through the store never reads more artifacts than this many. */
export const ARTIFACT_READ_LIMIT = 100;

/**
 * Reads full Artifacts through a store, at most `limit` of them. An artifact removed between the
 * listing and its read is skipped; any other read failure fails the search.
 */
export const readArtifactsUpTo = Effect.fn("suite.readArtifactsUpTo")(function* (
  store: SuiteArtifactStore,
  limit: number = ARTIFACT_READ_LIMIT,
) {
  const summaries = yield* store.list();
  const artifacts: Array<SuiteArtifact> = [];
  for (const summary of summaries.slice(0, limit)) {
    const read = yield* store.read(summary.name);
    if (Option.isSome(read)) artifacts.push(read.value);
  }
  return { artifacts, omitted: Math.max(0, summaries.length - limit) };
});

/**
 * Reads only the named Artifacts through a store, at most `limit` of them, in the order given.
 * Callers select the names first (see `selectArtifactCandidateNames`), so a search never reads
 * bodies past its budget. An artifact removed between the listing and its read is skipped;
 * `requested` counts the distinct names actually attempted.
 */
export const readArtifactsByName = Effect.fn("suite.readArtifactsByName")(function* (
  store: SuiteArtifactStore,
  names: ReadonlyArray<string>,
  limit: number = ARTIFACT_READ_LIMIT,
) {
  const wanted = [...new Set(names)].slice(0, Math.max(0, Math.floor(limit)));
  const artifacts: Array<SuiteArtifact> = [];
  for (const name of wanted) {
    const read = yield* store.read(name);
    if (Option.isSome(read)) artifacts.push(read.value);
  }
  return { artifacts, requested: wanted.length };
});

const NO_SUITE = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This tool is only available to threads in a Suite.",
});

export const artifactStoreOfCaller = Effect.fn("suite.artifactStoreOfCaller")(function* (
  ref?: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  const suites = yield* SuiteService.SuiteService;
  const mirrors = yield* SuiteMirror.SuiteMirror;

  const readLocal = (suiteId: Suite["id"], name: string) =>
    suites.readArtifact({ suiteId, name }).pipe(
      Effect.asSome,
      Effect.catchTags({
        SuiteInputError: () => Effect.succeed(Option.none<SuiteArtifact>()),
      }),
      Effect.mapError(suiteFailure),
    );
  const readMirrored = (home: SuiteMirror.SuiteMirrorHome, name: string) =>
    mirrors.read({ home, name }).pipe(
      Effect.asSome,
      Effect.catchTags({
        SuiteInputError: () => Effect.succeed(Option.none<SuiteArtifact>()),
      }),
      Effect.mapError(suiteFailure),
    );

  if (threadId !== undefined) {
    const home: Option.Option<{ readonly suite: Suite; readonly agent: boolean }> = yield* suites
      .suiteOfThread({ threadId })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(home)) {
      const { suite } = home.value;
      yield* assertOwnSuiteRef(ref, suite.id);
      return {
        store: {
          homeSuiteId: suite.id,
          list: () => suites.listArtifacts(suite.id).pipe(Effect.mapError(suiteFailure)),
          read: (name) => readLocal(suite.id, name),
          write: (input) =>
            suites
              .writeArtifact({ suiteId: suite.id, ...input, threadId })
              .pipe(Effect.map(summaryOf), Effect.mapError(suiteFailure)),
          delete: (name) =>
            suites.deleteArtifact({ suiteId: suite.id, name }).pipe(Effect.mapError(suiteFailure)),
        } satisfies SuiteArtifactStore,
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
          list: () => mirrors.list(mirror).pipe(Effect.mapError(suiteFailure)),
          read: (name) => readMirrored(mirror, name),
          write: (input) =>
            mirrors.write({ home: mirror, ...input, threadId }).pipe(Effect.mapError(suiteFailure)),
          delete: (name) =>
            mirrors.delete({ home: mirror, name }).pipe(Effect.mapError(suiteFailure)),
        } satisfies SuiteArtifactStore,
      };
    }

    return yield* NO_SUITE;
  }

  // An outside control client has no thread: it names the Suite and writes without one.
  if (!McpInvocationContext.externalControlClient(scope)) return yield* NO_SUITE;
  const { suite } = yield* suiteForCall(ref);
  return {
    store: {
      homeSuiteId: suite.id,
      list: () => suites.listArtifacts(suite.id).pipe(Effect.mapError(suiteFailure)),
      read: (name) => readLocal(suite.id, name),
      write: (input) =>
        suites
          .writeArtifact({ suiteId: suite.id, ...input })
          .pipe(Effect.map(summaryOf), Effect.mapError(suiteFailure)),
      delete: (name) =>
        suites.deleteArtifact({ suiteId: suite.id, name }).pipe(Effect.mapError(suiteFailure)),
    } satisfies SuiteArtifactStore,
  };
});
