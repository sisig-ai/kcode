/**
 * Maestro's consolidation writes: archive first in SQLite, then one whole-file batch, then the run
 * state. The file is JSON, so its single atomic save is the commit; the run row records the hashes
 * that let a crash be settled on the next boot.
 */
import {
  type ConsolidationOp,
  ConsolidationOp as ConsolidationOpSchema,
  MaestroMemoryEntry,
  MaestroMemoryKey,
  MaestroMemoryKind,
  MaestroMemoryText,
  type MemoryConsolidationSource,
  MemoryConsolidationSource as MemoryConsolidationSourceSchema,
  type MemoryProposal,
  MemoryProposalState,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest of file text already in hand.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MaestroMemory } from "../maestro/MaestroMemory.ts";
import {
  memoryFileContents,
  type MaestroMemoryBatchOp,
  type MaestroMemoryStoreError,
} from "../maestro/MaestroMemory.ts";
import {
  checkpointForRecall,
  wikiRecallCandidates,
  wordsOf,
  type RecallCheckpoint,
  type RecallWiki,
} from "../suite/recall.ts";
import { memoryStamp, type ConsolidationEntry, type VerifiedOp } from "./plan.ts";

const MAESTRO_SCOPE = "maestro";
const RECALL_BUDGET = 4_000;
const RECALL_QUOTE_MAX = 300;

/** A run, proposal, or archive write that cannot be applied as stored: wrong state, stale record. */
export class MaestroConsolidationError extends Schema.TaggedError<MaestroConsolidationError>()(
  "MaestroConsolidationError",
  { reason: TrimmedNonEmptyString },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface MaestroConsolidationShape {
  /** Archives and forgets the lossless operations of one run, then rewrites the whole file once. */
  readonly apply: (input: {
    readonly runId: string;
    readonly ops: ReadonlyArray<VerifiedOp>;
    readonly appliedAt: string;
  }) => Effect.Effect<
    { readonly applied: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
    MaestroConsolidationError | MaestroMemoryStoreError
  >;
  /** Settles a run a crash left in `applying`, by comparing the file's hash with the two recorded. */
  readonly settleApplyingRuns: Effect.Effect<
    void,
    MaestroConsolidationError | MaestroMemoryStoreError
  >;
  /** Puts back what a run removed, where the key is still absent, and is idempotent. */
  readonly undo: (input: {
    readonly runId: string;
  }) => Effect.Effect<
    { readonly restored: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
    MaestroConsolidationError | MaestroMemoryStoreError
  >;
  /** Applies a proposed operation as the user's decision, after the version check. */
  readonly approveProposal: (input: {
    readonly proposalId: string;
  }) => Effect.Effect<MemoryProposal, MaestroConsolidationError | MaestroMemoryStoreError>;
  readonly dismissProposal: (input: {
    readonly proposalId: string;
  }) => Effect.Effect<MemoryProposal, MaestroConsolidationError>;
  /** Maestro's memory, Suites' wiki pages, its daily checkpoints and its archive, as plain matching snippets. */
  readonly recall: (input: {
    readonly query: string;
    readonly wiki?: ReadonlyArray<RecallWiki> | undefined;
  }) => Effect.Effect<string, MaestroConsolidationError | MaestroMemoryStoreError>;
}

export class MaestroConsolidation extends Context.Service<
  MaestroConsolidation,
  MaestroConsolidationShape
>()("kcode/consolidation/MaestroConsolidation") {}

interface RunRow {
  readonly runId: string;
  readonly scopeId: string;
  readonly state: string;
  readonly snapshotJson: string;
  readonly appliedJson: string | null;
}

interface ProposalRow {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly runId: string;
  readonly opJson: string;
  readonly sourcesJson: string;
  readonly state: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface MaestroArchiveRecord {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly reason: string;
  readonly archivedAt: string;
}

const SnapshotEntry = Schema.Struct({
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  updatedAt: Schema.String,
});
type SnapshotEntry = typeof SnapshotEntry.Type;

const AppliedRecord = Schema.Struct({
  ops: Schema.Array(ConsolidationOpSchema),
  hashBefore: Schema.String,
  hashAfter: Schema.optional(Schema.String),
});
type AppliedRecord = typeof AppliedRecord.Type;

const decodeSnapshot = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(SnapshotEntry)),
);
const decodeApplied = Schema.decodeUnknownOption(Schema.fromJsonString(AppliedRecord));
const decodeOp = Schema.decodeUnknownOption(Schema.fromJsonString(ConsolidationOpSchema));
const decodeConsolidationSources = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(MemoryConsolidationSourceSchema)),
);
const isMemoryProposalState = Schema.is(MemoryProposalState);
const isMaestroConsolidationError = Schema.is(MaestroConsolidationError);

const sha256 = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

/** Encodes a value this build already holds as the JSON text a run row records. */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const archiveReasonOf = (op: ConsolidationOp): string =>
  op.op === "archive"
    ? `archive: ${op.reason}`
    : op.op === "forget"
      ? op.reason
      : `${op.op}: ${op.reason}`;

const consolidationKeysOf = (op: ConsolidationOp): ReadonlyArray<string> =>
  op.op === "merge" ? [...op.sourceKeys, op.newKey] : [op.key];

const toConsolidationEntry = (entry: MaestroMemoryEntry): ConsolidationEntry => ({
  key: entry.key,
  text: entry.text,
  kind: entry.kind,
  origin: null,
  updatedAt: entry.updatedAt,
  updatedByThreadId: null,
});

const charsOf = (entries: ReadonlyArray<MaestroMemoryEntry>): number =>
  entries.reduce((total, entry) => total + entry.text.length, 0);

interface RecallCandidate {
  readonly rank: number;
  readonly score: number;
  readonly date: string;
  readonly line: string;
  readonly wiki?: boolean | undefined;
}

export interface MaestroRecallInput {
  readonly query: string;
  readonly memories: ReadonlyArray<MaestroMemoryEntry>;
  readonly archived: ReadonlyArray<MaestroArchiveRecord>;
  readonly checkpoints: ReadonlyArray<RecallCheckpoint>;
  readonly wiki?: ReadonlyArray<RecallWiki> | undefined;
  readonly budget?: number | undefined;
}

const quoteOf = (quote: string): string =>
  quote.length <= RECALL_QUOTE_MAX ? quote : `${quote.slice(0, RECALL_QUOTE_MAX - 1)}…`;

/**
 * Searches Maestro's memory, Suites' wiki pages, its checkpoints and its archive for `query`,
 * returning whole lines until the 4,000-character budget is used. Maestro's own memory ranks
 * first, then wiki pages, then archived entries and daily checkpoints.
 */
const maestroRecall = (input: MaestroRecallInput): string => {
  const words = wordsOf(input.query);
  if (words.length === 0) return "Nothing matched a query with no words in it.";
  const score = (text: string) => {
    const lower = text.toLowerCase();
    return words.filter((word) => lower.includes(word)).length;
  };
  const candidates: Array<RecallCandidate> = [];
  for (const entry of input.memories) {
    const matched = score(`${entry.key} ${entry.text}`);
    if (matched === 0) continue;
    candidates.push({
      rank: entry.kind === "preference" ? 0 : 1,
      score: matched,
      date: entry.updatedAt.slice(0, 10),
      line: `[${entry.kind}] ${entry.key}: ${entry.text}`,
    });
  }
  for (const wikiHit of wikiRecallCandidates(input.wiki ?? [])) {
    candidates.push({
      rank: 2,
      score: wikiHit.score,
      date: wikiHit.date,
      line: `[wiki] ${wikiHit.ref}: ${wikiHit.snippet}`,
      wiki: true,
    });
  }
  for (const entry of input.archived) {
    const matched = score(`${entry.key} ${entry.text}`);
    if (matched === 0) continue;
    candidates.push({
      rank: 3,
      score: matched,
      date: entry.archivedAt.slice(0, 10),
      line: `[archived ${entry.kind}] ${entry.key}: ${entry.text} (${entry.reason})`,
    });
  }
  for (const checkpoint of input.checkpoints) {
    const push = (text: string, line: string) => {
      const matched = score(text);
      if (matched === 0) return;
      candidates.push({
        rank: 4,
        score: matched,
        date: checkpoint.localDate,
        line,
      });
    };
    push(
      checkpoint.direction,
      `[checkpoint ${checkpoint.localDate}] Direction: ${checkpoint.direction}`,
    );
    for (const outcome of checkpoint.dayOutcomes) {
      push(outcome, `[checkpoint ${checkpoint.localDate}] Outcome: ${outcome}`);
    }
    for (const item of checkpoint.ledger) {
      push(
        `${item.quote} ${item.gloss}`,
        `[checkpoint ${checkpoint.localDate}] "${quoteOf(item.quote)}" - ${item.gloss}`,
      );
    }
  }
  if (candidates.length === 0) {
    return `Nothing in Maestro's memory, Suites' wikis, checkpoints or archive matched "${input.query.trim()}".`;
  }
  const sorted = candidates.sort(
    (left, right) =>
      left.rank - right.rank ||
      right.score - left.score ||
      (left.date < right.date ? 1 : left.date > right.date ? -1 : 0),
  );
  const budget = input.budget ?? RECALL_BUDGET;
  // Wiki hits share at most half the budget when a lower-ranked source could still use the rest.
  const wikiBudget = sorted.some((candidate) => candidate.wiki !== true)
    ? Math.floor(budget / 2)
    : budget;
  const lines: Array<string> = [];
  let used = 0;
  let wikiUsed = 0;
  let wikiIncluded = false;
  for (const candidate of sorted) {
    // The newline between lines counts too, so the report never outgrows its budget.
    const size = candidate.line.length + (lines.length === 0 ? 0 : 1);
    if (candidate.wiki === true) {
      if (wikiUsed + size > wikiBudget || used + size > budget) continue;
      wikiUsed += size;
      wikiIncluded = true;
    } else if (used + size > budget) {
      break;
    }
    lines.push(candidate.line);
    used += size;
  }
  const left = sorted.length - lines.length;
  const notes = [
    ...(wikiIncluded ? ["Read a wiki page with suite_wiki_read {suite, slug}."] : []),
    ...(left === 0
      ? []
      : [
          `${left} more ${
            left === 1 ? "match is" : "matches are"
          } left out to stay under ${budget} characters; search with narrower words.`,
        ]),
  ];
  const body = lines.join("\n");
  return notes.length === 0 ? body : `${body}\n\n${notes.join(" ")}`;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memory = yield* MaestroMemory;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const sqlFailure = (cause: unknown): MaestroConsolidationError =>
    isMaestroConsolidationError(cause)
      ? cause
      : new MaestroConsolidationError({
          reason: "Maestro's consolidation store failed to read or write.",
        });

  const readRun = Effect.fnUntraced(function* (runId: string) {
    const rows = yield* sql<RunRow>`
      SELECT run_id AS "runId", scope_id AS "scopeId", state,
             snapshot_json AS "snapshotJson", applied_json AS "appliedJson"
      FROM memory_consolidation_runs
      WHERE run_id = ${runId}
    `.pipe(Effect.mapError(sqlFailure));
    return rows[0];
  });

  const requireRun = Effect.fnUntraced(function* (runId: string) {
    const run = yield* readRun(runId);
    if (run === undefined || run.scopeId !== MAESTRO_SCOPE) {
      return yield* new MaestroConsolidationError({
        reason: `No Maestro consolidation run "${runId}" exists.`,
      });
    }
    return run;
  });

  const insertArchiveRow = Effect.fnUntraced(function* (input: {
    readonly archiveId: string;
    readonly runId: string;
    readonly source: MemoryConsolidationSource;
    readonly reason: string;
    readonly replacedBy: string | null;
    readonly archivedAt: string;
  }) {
    yield* sql`
      INSERT INTO memory_archive (
        archive_id, scope_id, suite_id, run_id, key, text, kind, origin, updated_at,
        updated_by_thread_id, reason, replaced_by, archived_at
      ) VALUES (
        ${input.archiveId}, ${MAESTRO_SCOPE}, NULL, ${input.runId}, ${input.source.key},
        ${input.source.text}, ${input.source.kind}, ${input.source.origin}, ${input.source.updatedAt},
        NULL, ${input.reason}, ${input.replacedBy}, ${input.archivedAt}
      )
    `.pipe(Effect.mapError(sqlFailure));
  });

  const deleteArchiveRowsOfRun = (runId: string) =>
    sql`
      DELETE FROM memory_archive WHERE scope_id = ${MAESTRO_SCOPE} AND run_id = ${runId}
    `.pipe(Effect.mapError(sqlFailure));

  const deleteArchiveRowsById = (archiveIds: ReadonlyArray<string>) =>
    archiveIds.length === 0
      ? Effect.void
      : sql`
          DELETE FROM memory_archive WHERE archive_id IN ${sql.in(archiveIds)}
        `.pipe(Effect.mapError(sqlFailure));

  const markRunFailed = (runId: string) =>
    sql`
      UPDATE memory_consolidation_runs SET state = 'failed'
      WHERE run_id = ${runId} AND state = 'applying'
    `.pipe(Effect.mapError(sqlFailure));

  const apply: MaestroConsolidationShape["apply"] = Effect.fn("MaestroConsolidation.apply")(
    function* (input) {
      const run = yield* requireRun(input.runId);
      if (run.state !== "planned") {
        return yield* new MaestroConsolidationError({
          reason: `Run "${input.runId}" is ${run.state}, so it cannot be applied.`,
        });
      }

      const before = yield* memory.read();
      const hashBefore = yield* memory.fileHash;
      const remaining = new Map(before.map((entry) => [entry.key, entry] as const));
      const removes: Array<MaestroMemoryBatchOp> = [];
      const archived: Array<{
        readonly source: MemoryConsolidationSource;
        readonly reason: string;
      }> = [];
      const skipped: Array<string> = [];
      for (const verified of input.ops) {
        const op = verified.op;
        if (op.op === "rewrite" || op.op === "merge") {
          // New text always goes to a person, so a lossless run carries only these two.
          return yield* new MaestroConsolidationError({
            reason:
              "A run applies only archive and forget; a rewrite or merge waits for the user as a proposal.",
          });
        }
        const key = op.key;
        const source = verified.sources.find((candidate) => candidate.key === key);
        const current = remaining.get(key);
        if (
          source === undefined ||
          current === undefined ||
          current.updatedAt !== source.updatedAt
        ) {
          skipped.push(key);
          continue;
        }
        remaining.delete(key);
        removes.push({ kind: "remove", key, expectedUpdatedAt: source.updatedAt });
        archived.push({ source, reason: archiveReasonOf(op) });
      }

      // The bytes the batch will write, so a crash after it can be settled by hash alone.
      const expectedHashAfter = sha256(memoryFileContents([...remaining.values()]));
      yield* Effect.gen(function* () {
        for (const entry of archived) {
          yield* insertArchiveRow({
            archiveId: yield* randomUuidV4,
            runId: input.runId,
            source: entry.source,
            reason: entry.reason,
            replacedBy: null,
            archivedAt: input.appliedAt,
          });
        }
        yield* sql`
          UPDATE memory_consolidation_runs
          SET state = 'applying',
              applied_json = ${encodeJson({
                ops: input.ops.map((verified) => verified.op),
                hashBefore,
                hashAfter: expectedHashAfter,
              })}
          WHERE run_id = ${input.runId}
        `.pipe(Effect.mapError(sqlFailure));
      }).pipe(sql.withTransaction, Effect.mapError(sqlFailure));

      const batch = yield* memory.applyBatch({ ops: removes }).pipe(
        Effect.catchTags({
          MaestroMemoryStoreError: Effect.fn("MaestroConsolidation.apply.failed")(
            function* (error) {
              yield* deleteArchiveRowsOfRun(input.runId);
              yield* markRunFailed(input.runId);
              return yield* error;
            },
          ),
        }),
      );

      const after = yield* memory.read();
      yield* sql`
        UPDATE memory_consolidation_runs
        SET state = 'applied',
            applied_json = ${encodeJson({
              ops: input.ops.map((verified) => verified.op),
              hashBefore: batch.hashBefore,
              hashAfter: batch.hashAfter,
            })},
            applied_at = ${input.appliedAt},
            stamp_after = ${memoryStamp(after.map(toConsolidationEntry))},
            chars_after = ${charsOf(after)}
        WHERE run_id = ${input.runId}
      `.pipe(Effect.mapError(sqlFailure));

      return { applied: batch.applied, skipped: [...skipped, ...batch.skipped] } as const;
    },
  );

  const settleApplyingRuns: MaestroConsolidationShape["settleApplyingRuns"] = Effect.gen(
    function* () {
      const rows = yield* sql<{ readonly runId: string; readonly appliedJson: string | null }>`
        SELECT run_id AS "runId", applied_json AS "appliedJson"
        FROM memory_consolidation_runs
        WHERE scope_id = ${MAESTRO_SCOPE} AND state = 'applying'
      `.pipe(Effect.mapError(sqlFailure));
      for (const row of rows) {
        const record = Option.getOrNull(decodeApplied(row.appliedJson ?? ""));
        const current = yield* memory.fileHash;
        // A run with no readable record cannot prove anything, so it is marked failed.
        if (record !== null && record.hashAfter !== undefined && current === record.hashAfter) {
          const after = yield* memory.read();
          const at = yield* nowIso;
          yield* sql`
            UPDATE memory_consolidation_runs
            SET state = 'applied',
                applied_at = COALESCE(applied_at, ${at}),
                stamp_after = ${memoryStamp(after.map(toConsolidationEntry))},
                chars_after = ${charsOf(after)}
            WHERE run_id = ${row.runId} AND state = 'applying'
          `.pipe(Effect.mapError(sqlFailure));
          continue;
        }
        if (record === null || current === record.hashBefore) {
          // The batch never wrote: the archive rows describe a removal that did not happen.
          yield* deleteArchiveRowsOfRun(row.runId);
        } else {
          // The file moved for another reason. The batch may have landed, so its text stays archived.
          yield* Effect.logWarning("A Maestro consolidation run could not be settled by hash.", {
            runId: row.runId,
          });
        }
        yield* sql`
          UPDATE memory_consolidation_runs SET state = 'failed'
          WHERE run_id = ${row.runId} AND state = 'applying'
        `.pipe(Effect.mapError(sqlFailure));
      }
    },
  ).pipe(Effect.withSpan("MaestroConsolidation.settleApplyingRuns"));

  const undo: MaestroConsolidationShape["undo"] = Effect.fn("MaestroConsolidation.undo")(
    function* (input) {
      const run = yield* requireRun(input.runId);
      if (run.state === "undone") return { restored: [], skipped: [] } as const;
      if (run.state !== "applied") {
        return yield* new MaestroConsolidationError({
          reason: `Run "${input.runId}" is ${run.state}, so there is nothing to undo.`,
        });
      }
      const snapshot = Option.getOrNull(decodeSnapshot(run.snapshotJson));
      const record = Option.getOrNull(decodeApplied(run.appliedJson ?? ""));
      if (snapshot === null || record === null) {
        return yield* new MaestroConsolidationError({
          reason: `Run "${input.runId}" holds a record this build cannot read.`,
        });
      }
      const currentKeys = new Set((yield* memory.read()).map((entry) => entry.key));
      const byKey = new Map(snapshot.map((entry) => [entry.key, entry] as const));
      const at = yield* nowIso;
      const upserts: Array<MaestroMemoryBatchOp> = [];
      const skipped: Array<string> = [];
      const claimed = new Set<string>();
      for (const op of record.ops) {
        for (const key of consolidationKeysOf(op)) {
          if (claimed.has(key)) continue;
          claimed.add(key);
          const entry = byKey.get(key);
          if (entry === undefined) continue;
          if (currentKeys.has(key)) {
            skipped.push(key);
            continue;
          }
          upserts.push({
            kind: "upsert",
            entry: { ...entry, updatedAt: at },
            expectedUpdatedAt: null,
          });
        }
      }
      const batch =
        upserts.length === 0
          ? { applied: [] as ReadonlyArray<string>, skipped: [] as ReadonlyArray<string> }
          : yield* memory.applyBatch({ ops: upserts });
      yield* sql`
        UPDATE memory_consolidation_runs SET state = 'undone', undone_at = ${at}
        WHERE run_id = ${input.runId}
      `.pipe(Effect.mapError(sqlFailure));
      return { restored: batch.applied, skipped: [...skipped, ...batch.skipped] } as const;
    },
  );

  const readProposalRow = Effect.fnUntraced(function* (proposalId: string) {
    const rows = yield* sql<ProposalRow>`
      SELECT proposal_id AS "proposalId", scope_id AS "scopeId", run_id AS "runId",
             op_json AS "opJson", sources_json AS "sourcesJson", state,
             created_at AS "createdAt", resolved_at AS "resolvedAt"
      FROM memory_proposals
      WHERE proposal_id = ${proposalId}
    `.pipe(Effect.mapError(sqlFailure));
    const row = rows[0];
    return row === undefined || row.scopeId !== MAESTRO_SCOPE
      ? Option.none<ProposalRow>()
      : Option.some(row);
  });

  const requireProposal = Effect.fnUntraced(function* (proposalId: string) {
    const stored = yield* readProposalRow(proposalId);
    if (Option.isNone(stored)) {
      return yield* new MaestroConsolidationError({
        reason: `No Maestro memory proposal "${proposalId}" exists.`,
      });
    }
    return stored.value;
  });

  const toMemoryProposal = Effect.fnUntraced(function* (row: ProposalRow) {
    const op = Option.getOrNull(decodeOp(row.opJson));
    const sources = Option.getOrNull(decodeConsolidationSources(row.sourcesJson));
    if (op === null || sources === null) {
      return yield* new MaestroConsolidationError({
        reason: `Proposal "${row.proposalId}" holds a record this build cannot read.`,
      });
    }
    return {
      proposalId: row.proposalId,
      runId: row.runId,
      op,
      sources,
      state: isMemoryProposalState(row.state) ? row.state : "pending",
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
    } satisfies MemoryProposal;
  });

  const approveProposal: MaestroConsolidationShape["approveProposal"] = Effect.fn(
    "MaestroConsolidation.approveProposal",
  )(function* (input) {
    const row = yield* requireProposal(input.proposalId);
    if (row.state !== "pending") return yield* toMemoryProposal(row);
    const proposal = yield* toMemoryProposal(row);
    const current = yield* memory.read();
    const byKey = new Map(current.map((entry) => [entry.key, entry] as const));
    const at = yield* nowIso;
    const changedSource = proposal.sources.some(
      (source) => byKey.get(source.key)?.updatedAt !== source.updatedAt,
    );
    const newKeyTaken =
      proposal.op.op === "merge" &&
      byKey.has(proposal.op.newKey) &&
      !proposal.op.sourceKeys.includes(proposal.op.newKey);
    if (changedSource || newKeyTaken) {
      yield* sql`
        UPDATE memory_proposals SET state = 'stale', resolved_at = ${at}
        WHERE proposal_id = ${input.proposalId}
      `.pipe(Effect.mapError(sqlFailure));
      return yield* toMemoryProposal(yield* requireProposal(input.proposalId));
    }

    const op = proposal.op;
    const batchOps: Array<MaestroMemoryBatchOp> = [];
    const archived: Array<{
      readonly source: MemoryConsolidationSource;
      readonly replacedBy: string | null;
    }> = [];
    switch (op.op) {
      case "archive":
      case "forget": {
        const source = proposal.sources.find((candidate) => candidate.key === op.key);
        if (source !== undefined) {
          archived.push({ source, replacedBy: null });
          batchOps.push({ kind: "remove", key: op.key, expectedUpdatedAt: source.updatedAt });
        }
        break;
      }
      case "rewrite": {
        const source = proposal.sources.find((candidate) => candidate.key === op.key);
        const entry = byKey.get(op.key);
        if (source !== undefined && entry !== undefined) {
          archived.push({ source, replacedBy: op.key });
          batchOps.push({
            kind: "upsert",
            entry: { key: op.key, text: op.text, kind: entry.kind, updatedAt: at },
            expectedUpdatedAt: source.updatedAt,
          });
        }
        break;
      }
      case "merge": {
        for (const key of op.sourceKeys) {
          const source = proposal.sources.find((candidate) => candidate.key === key);
          if (source === undefined) continue;
          archived.push({ source, replacedBy: op.newKey });
          batchOps.push({ kind: "remove", key, expectedUpdatedAt: source.updatedAt });
        }
        // The new key is absent, or a source key the removes above just freed.
        batchOps.push({
          kind: "upsert",
          entry: { key: op.newKey, text: op.text, kind: op.kind, updatedAt: at },
          expectedUpdatedAt: null,
        });
        break;
      }
    }

    const archiveIds: Array<string> = [];
    for (const entry of archived) {
      const archiveId = yield* randomUuidV4;
      archiveIds.push(archiveId);
      yield* insertArchiveRow({
        archiveId,
        runId: row.runId,
        source: entry.source,
        reason: `approved ${op.op}`,
        replacedBy: entry.replacedBy,
        archivedAt: at,
      });
    }
    yield* memory.applyBatch({ ops: batchOps }).pipe(
      Effect.catchTags({
        MaestroMemoryStoreError: Effect.fn("MaestroConsolidation.approveProposal.failed")(
          function* (error) {
            yield* deleteArchiveRowsById(archiveIds);
            return yield* error;
          },
        ),
      }),
    );
    yield* sql`
      UPDATE memory_proposals SET state = 'approved', resolved_at = ${at}
      WHERE proposal_id = ${input.proposalId}
    `.pipe(Effect.mapError(sqlFailure));
    return yield* toMemoryProposal(yield* requireProposal(input.proposalId));
  });

  const dismissProposal: MaestroConsolidationShape["dismissProposal"] = Effect.fn(
    "MaestroConsolidation.dismissProposal",
  )(function* (input) {
    const row = yield* requireProposal(input.proposalId);
    if (row.state === "pending") {
      yield* sql`
        UPDATE memory_proposals SET state = 'dismissed', resolved_at = ${yield* nowIso}
        WHERE proposal_id = ${input.proposalId}
      `.pipe(Effect.mapError(sqlFailure));
    }
    return yield* toMemoryProposal(yield* requireProposal(input.proposalId));
  });

  const recall: MaestroConsolidationShape["recall"] = Effect.fn("MaestroConsolidation.recall")(
    function* (input) {
      const memories = yield* memory.read();
      const archived = yield* sql<MaestroArchiveRecord>`
        SELECT key, text, kind, reason, archived_at AS "archivedAt"
        FROM memory_archive
        WHERE scope_id = ${MAESTRO_SCOPE}
        ORDER BY archived_at DESC
      `.pipe(Effect.mapError(sqlFailure));
      const checkpointRows = yield* sql<{
        readonly localDate: string;
        readonly checkpointJson: string | null;
      }>`
        SELECT local_date AS "localDate", checkpoint_json AS "checkpointJson"
        FROM coordinator_rollovers
        WHERE scope_id = ${MAESTRO_SCOPE}
          AND state IN ('ready', 'applied')
          AND checkpoint_json IS NOT NULL
        ORDER BY local_date DESC
      `.pipe(Effect.mapError(sqlFailure));
      const checkpoints = checkpointRows.flatMap((row) => {
        const checkpoint = checkpointForRecall(row.localDate, row.checkpointJson);
        return checkpoint === null ? [] : [checkpoint];
      });
      return maestroRecall({
        query: input.query,
        memories,
        archived,
        checkpoints,
        wiki: input.wiki ?? [],
      });
    },
  );

  // A run a crash left applying is settled once, before any new consolidation can start.
  yield* settleApplyingRuns.pipe(Effect.orDie);

  return MaestroConsolidation.of({
    apply,
    settleApplyingRuns,
    undo,
    approveProposal,
    dismissProposal,
    recall,
  });
});

/**
 * A hand forget is an erase: the archive keeps no copy of a key the user removed from Settings.
 * The Maestro agent's own forget tool does not call this.
 */
export const eraseArchivedEntries = Effect.fn("MaestroConsolidation.eraseArchivedEntries")(
  function* (key: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      DELETE FROM memory_archive WHERE scope_id = ${MAESTRO_SCOPE} AND key = ${key}
    `.pipe(
      Effect.mapError(
        () =>
          new MaestroConsolidationError({
            reason: "Maestro's consolidation store failed to read or write.",
          }),
      ),
    );
  },
);

export const layer = Layer.effect(MaestroConsolidation, make);
