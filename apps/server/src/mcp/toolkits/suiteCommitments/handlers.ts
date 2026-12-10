import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import type { SuiteArtifact, SuiteId, ThreadId } from "@kcode/contracts";
import { suiteScopeId } from "@kcode/contracts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import {
  checkpointForRecall,
  recall,
  type RecallArchive,
  type RecallCheckpoint,
  type RecallCommitment,
  type RecallMemory,
  type RecallWiki,
} from "../../../suite/recall.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteAgentOrExternal, suiteFailure } from "../suite/access.ts";
import { artifactStoreOfCaller } from "../suiteArtifacts/store.ts";
import { memoryStoreOfCaller } from "../suiteMemory/store.ts";
import { WIKI_NOT_SHARED, wikiStoreOfCaller } from "../suiteWiki/store.ts";
import {
  SuiteCommitmentsToolkit,
  type SuiteCommitmentCloseInput,
  type SuiteCommitmentListInput,
  type SuiteCommitmentOpenInput,
  type SuiteCommitmentUpdateInput,
  type SuiteRecallInput,
} from "./tools.ts";

/** A recall never reads more artifacts than this many. */
const RECALL_ARTIFACT_LIMIT = 100;

const WIKI_HITS_NOTE =
  "Wiki pages are this Suite's compiled record; read one with suite_wiki_read.";
const WIKI_NOT_ARRIVED_NOTE =
  "The wiki copy has not arrived on this machine yet, so no wiki pages are included.";
const MEMORY_NOT_ARRIVED_NOTE =
  "This machine has no copy of the Suite's memory yet, so no memory entries are included.";
const COMMITMENTS_ON_HOME_NOTE =
  "Commitments, archived entries and daily checkpoints stay on the Suite's own machine, so they are not included here.";

interface ArchiveRow {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly reason: string;
  readonly archivedAt: string;
}

interface CheckpointRow {
  readonly localDate: string;
  readonly checkpointJson: string | null;
}

/** Archive rows and checkpoints are this machine's journal; an empty journal recalls nothing. */
const readJournal = Effect.fnUntraced(function* (suiteId: SuiteId, coordinatorThreadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const archived = yield* sql<ArchiveRow>`
    SELECT key, text, kind, reason, archived_at AS "archivedAt" FROM memory_archive
    WHERE scope_id = ${suiteScopeId(suiteId)}
    ORDER BY archived_at DESC
  `.pipe(
    Effect.mapError(
      (cause) => new SuiteService.SuiteStoreError({ operation: "consolidation", cause }),
    ),
    Effect.mapError(suiteFailure),
  );
  const checkpoints = yield* sql<CheckpointRow>`
    SELECT local_date AS "localDate", checkpoint_json AS "checkpointJson"
    FROM coordinator_rollovers
    WHERE thread_id = ${coordinatorThreadId}
      AND scope_id = ${suiteScopeId(suiteId)}
      AND state IN ('ready', 'applied')
      AND checkpoint_json IS NOT NULL
    ORDER BY local_date DESC
  `.pipe(
    Effect.mapError(
      (cause) => new SuiteService.SuiteStoreError({ operation: "consolidation", cause }),
    ),
    Effect.mapError(suiteFailure),
  );
  return {
    archived: archived satisfies ReadonlyArray<RecallArchive>,
    checkpoints: checkpoints.flatMap((row) => {
      const checkpoint = checkpointForRecall(row.localDate, row.checkpointJson);
      return checkpoint === null ? [] : [checkpoint satisfies RecallCheckpoint];
    }),
  };
});

export const layer = McpToolAccess.toLayer(SuiteCommitmentsToolkit, {
  suite_commitment_open: McpToolAccess.actsAsCallerOrExternal((input: SuiteCommitmentOpenInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteAgentOrExternal(input.suite);
      const suites = yield* SuiteService.SuiteService;
      const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
      // A thread without an environment is one on this machine.
      const thread =
        input.threadId === undefined
          ? undefined
          : {
              environmentId: input.environmentId ?? (yield* environment.getEnvironmentId),
              threadId: input.threadId,
            };
      return yield* suites
        .openCommitment({
          suiteId: suite.id,
          outcome: input.outcome,
          doneWhen: input.doneWhen,
          owner: input.owner ?? "coordinator",
          source: "agent",
          ...(thread === undefined ? {} : { thread }),
          ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
          ...(input.retryAt === undefined ? {} : { retryAt: input.retryAt }),
          ...(input.reliesOn === undefined ? {} : { reliesOn: input.reliesOn }),
        })
        .pipe(Effect.mapError(suiteFailure));
    }),
  ),
  suite_commitment_update: McpToolAccess.actsAsCallerOrExternal(
    (input: SuiteCommitmentUpdateInput) =>
      Effect.gen(function* () {
        const suite = yield* suiteAgentOrExternal(input.suite);
        const suites = yield* SuiteService.SuiteService;
        return yield* suites
          .updateCommitment({
            suiteId: suite.id,
            commitmentId: input.id,
            ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
            ...(input.doneWhen === undefined ? {} : { doneWhen: input.doneWhen }),
            ...(input.owner === undefined ? {} : { owner: input.owner }),
            ...(input.state === undefined ? {} : { state: input.state }),
            ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
            ...(input.retryAt === undefined ? {} : { retryAt: input.retryAt }),
            ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
          })
          .pipe(Effect.mapError(suiteFailure));
      }),
  ),
  suite_commitment_close: McpToolAccess.actsAsCallerOrExternal((input: SuiteCommitmentCloseInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteAgentOrExternal(input.suite);
      const suites = yield* SuiteService.SuiteService;
      return yield* suites
        .closeCommitment({
          suiteId: suite.id,
          commitmentId: input.id,
          state: input.state,
          resolution: input.resolution,
          ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        })
        .pipe(Effect.mapError(suiteFailure));
    }),
  ),
  suite_commitment_list: McpToolAccess.readsAsCallerOrExternal((input: SuiteCommitmentListInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteAgentOrExternal(input.suite);
      const suites = yield* SuiteService.SuiteService;
      const commitments = yield* suites
        .listCommitments({
          suiteId: suite.id,
          ...(input.includeClosed === undefined ? {} : { includeClosed: input.includeClosed }),
        })
        .pipe(Effect.mapError(suiteFailure));
      return { commitments: [...commitments] };
    }),
  ),
  suite_recall: McpToolAccess.readsAsCaller((input: SuiteRecallInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const suites = yield* SuiteService.SuiteService;
      const threadId = scope.thread?.threadId;
      const home =
        threadId === undefined
          ? Option.none()
          : yield* suites
              .suiteOfThread({ threadId })
              .pipe(Effect.orElseSucceed(() => Option.none()));
      const localSuite = Option.isSome(home) ? home.value.suite : undefined;
      const notes: Array<string> = [];

      // Resolving the stores refuses a thread in no Suite, and picks this Suite's storage.
      const { store: memoryStore } = yield* memoryStoreOfCaller();
      const { store: artifactStore } = yield* artifactStoreOfCaller();
      const { store: wikiStore } = yield* wikiStoreOfCaller();

      let memories: ReadonlyArray<RecallMemory> = [];
      const memoryRead = yield* Effect.result(memoryStore.read());
      if (Result.isSuccess(memoryRead)) {
        memories = memoryRead.success.entries;
      } else if (memoryRead.failure.message === SuiteMirror.MEMORY_NOT_SHARED) {
        notes.push(MEMORY_NOT_ARRIVED_NOTE);
      } else {
        return yield* memoryRead.failure;
      }

      let wiki: ReadonlyArray<RecallWiki> = [];
      const wikiSearch = yield* Effect.result(wikiStore.search(input.query));
      if (Result.isSuccess(wikiSearch)) {
        if (wikiSearch.success.enabled) {
          wiki = wikiSearch.success.results.map((hit) => ({
            slug: hit.slug,
            title: hit.title,
            excerpt: hit.excerpt,
            updatedAt: hit.updatedAt,
          }));
        }
      } else if (wikiSearch.failure.message === WIKI_NOT_SHARED) {
        notes.push(WIKI_NOT_ARRIVED_NOTE);
      }
      // Any other wiki failure contributes no wiki hits rather than failing the recall.

      const summaries = yield* artifactStore.list();
      const artifacts: Array<SuiteArtifact> = [];
      for (const summary of summaries.slice(0, RECALL_ARTIFACT_LIMIT)) {
        const read = yield* Effect.result(artifactStore.read(summary.name));
        if (Result.isSuccess(read)) {
          artifacts.push(read.success);
        } else if (!read.failure.message.startsWith("No artifact named")) {
          // An artifact removed between the listing and the read is simply not recalled.
          return yield* read.failure;
        }
      }

      let commitments: ReadonlyArray<RecallCommitment> = [];
      let archived: ReadonlyArray<RecallArchive> = [];
      let checkpoints: ReadonlyArray<RecallCheckpoint> = [];
      if (localSuite !== undefined) {
        commitments = yield* suites
          .listCommitments({ suiteId: localSuite.id, includeClosed: true })
          .pipe(Effect.mapError(suiteFailure));
        const journal = yield* readJournal(localSuite.id, localSuite.coordinatorThreadId);
        archived = journal.archived;
        checkpoints = journal.checkpoints;
      } else {
        notes.push(COMMITMENTS_ON_HOME_NOTE);
      }

      const recalled = recall({
        query: input.query,
        memories,
        commitments,
        artifacts,
        wiki,
        archived,
        checkpoints,
      });
      const allNotes = [
        recalled.note,
        ...(recalled.results.some((hit) => hit.source === "wiki") ? [WIKI_HITS_NOTE] : []),
        ...notes,
      ].filter((note) => note !== undefined);
      return {
        results: recalled.results,
        ...(allNotes.length === 0 ? {} : { note: allNotes.join(" ") }),
      };
    }),
  ),
});
