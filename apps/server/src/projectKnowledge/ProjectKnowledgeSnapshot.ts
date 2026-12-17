/**
 * Portable export and import of a project's knowledge. Rows carry no project id, no workspace path
 * and no local auto-increment id, so the same bundle imports under any target project id.
 */
import {
  type ProjectId,
  ProjectKnowledgeSnapshot as ProjectKnowledgeSnapshotSchema,
  type ProjectKnowledgeSnapshot as ProjectKnowledgeSnapshotType,
} from "@kcode/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous SHA-256 over canonical JSON already in memory.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { canonicalJson } from "../controlPlane/SuiteSnapshot.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import {
  ProjectKnowledgeNotFoundError,
  ProjectKnowledgeSnapshotError,
  ProjectKnowledgeStoreError,
} from "./ProjectKnowledge.ts";

export const PROJECT_KNOWLEDGE_SNAPSHOT_TABLES = [
  "project_knowledge",
  "project_memories",
  "project_memory_history",
  "project_memory_tombstones",
  "project_artifacts",
  "project_wiki_pages",
  "project_wiki_page_revisions",
  "project_wiki_claims",
  "project_wiki_source_state",
  "project_wiki_runs",
] as const;

type SnapshotTable = (typeof PROJECT_KNOWLEDGE_SNAPSHOT_TABLES)[number];

/** Primary-key columns, in name order, which keeps the digest stable. */
const ORDER_OF: Record<SnapshotTable, ReadonlyArray<string>> = {
  project_knowledge: ["project_id"],
  project_memories: ["key"],
  project_memory_history: ["key", "version"],
  project_memory_tombstones: ["key"],
  project_artifacts: ["name"],
  project_wiki_pages: ["page_id"],
  project_wiki_page_revisions: ["page_id", "revision"],
  project_wiki_claims: ["claim_id"],
  project_wiki_source_state: ["source_kind", "source_ref"],
  project_wiki_runs: ["run_id"],
};

const decodeSnapshot = Schema.decodeUnknownEffect(ProjectKnowledgeSnapshotSchema);

const quoted = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

const digestOf = (tables: ProjectKnowledgeSnapshotType["tables"]): string =>
  NodeCrypto.createHash("sha256").update(canonicalJson(tables)).digest("hex");

const applyFixUps = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  table: SnapshotTable,
  columns: ReadonlySet<string>,
  row: Record<string, unknown>,
) {
  const fixed: Record<string, unknown> = { ...row };
  if (columns.has("updated_by_thread_id")) {
    const threadId = fixed["updated_by_thread_id"];
    if (typeof threadId === "string") {
      const existing = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId"
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
        LIMIT 1
      `;
      if (existing.length === 0) fixed["updated_by_thread_id"] = null;
    }
  }
  if (table === "project_wiki_runs" && fixed["state"] === "claimed") {
    fixed["state"] = "failed";
    if (columns.has("summary")) fixed["summary"] = "Interrupted by a move.";
  }
  return fixed;
});

const insertRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  table: SnapshotTable,
  columns: ReadonlySet<string>,
  targetProjectId: ProjectId,
  row: Record<string, unknown>,
) {
  const present = [
    "project_id",
    ...Object.keys(row).filter((column) => column !== "project_id" && columns.has(column)),
  ];
  const values = present.map((column) =>
    column === "project_id" ? targetProjectId : (row[column] ?? null),
  );
  yield* sql.unsafe(
    `INSERT INTO ${quoted(table)} (${present.map(quoted).join(", ")}) VALUES (${present
      .map(() => "?")
      .join(", ")})`,
    values,
  );
});

export const exportProjectKnowledgeSnapshot = Effect.fn("ProjectKnowledgeSnapshot.export")(
  function* (projectId: ProjectId) {
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const project = yield* projects
      .get(projectId)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectKnowledgeStoreError({ operation: "export-snapshot", cause }),
        ),
      );
    if (Option.isNone(project)) {
      return yield* new ProjectKnowledgeNotFoundError({ projectId });
    }

    const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
            const rows = yield* sql.unsafe<Record<string, unknown>>(
              `SELECT * FROM ${quoted(table)} WHERE ${quoted("project_id")} = ? ORDER BY ${ORDER_OF[
                table
              ]
                .map(quoted)
                .join(", ")}`,
              [projectId],
            );
            tables[table] = rows.map((row) =>
              Object.fromEntries(Object.entries(row).filter(([column]) => column !== "project_id")),
            );
          }
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new ProjectKnowledgeStoreError({ operation: "export-snapshot", cause })),
        }),
      );

    const resolver = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const repository = Option.isSome(resolver)
      ? yield* resolver.value.resolve(project.value.workspaceRoot).pipe(
          Effect.map((identity) =>
            identity === null ? null : { canonicalKey: identity.canonicalKey },
          ),
          Effect.orElseSucceed(() => null),
        )
      : null;

    return {
      version: 1 as const,
      kind: "project-knowledge" as const,
      // The bundle carries no local project identity, so it moves to any project id or machine.
      title: project.value.title,
      repository,
      exportedAt: DateTime.formatIso(yield* DateTime.now),
      tables,
      digest: digestOf(tables),
    } satisfies ProjectKnowledgeSnapshotType;
  },
);

export const importProjectKnowledgeSnapshot = Effect.fn("ProjectKnowledgeSnapshot.import")(
  function* (input: { readonly snapshot: unknown; readonly targetProjectId: ProjectId }) {
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const decoded = yield* decodeSnapshot(input.snapshot).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line kcode/require-error-cause -- Snapshot error carries a fixed reason; no cause field.
          new ProjectKnowledgeSnapshotError({
            reason: "This project knowledge snapshot is not valid.",
          }),
      ),
    );
    if (digestOf(decoded.tables) !== decoded.digest) {
      return yield* new ProjectKnowledgeSnapshotError({
        reason:
          "This project knowledge snapshot does not match its digest, so it was not imported.",
      });
    }
    const project = yield* projects
      .get(input.targetProjectId)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectKnowledgeStoreError({ operation: "import-snapshot", cause }),
        ),
      );
    if (Option.isNone(project)) {
      return yield* new ProjectKnowledgeNotFoundError({ projectId: input.targetProjectId });
    }

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const claimed = yield* sql<{ readonly runId: string }>`
            SELECT run_id AS "runId" FROM project_wiki_runs
            WHERE project_id = ${input.targetProjectId} AND state = 'claimed'
            LIMIT 1
          `;
          if (claimed.length > 0) {
            return yield* new ProjectKnowledgeSnapshotError({
              reason: "A wiki run is in progress for this project. Try again when it finishes.",
            });
          }
          const columnsByTable = new Map<SnapshotTable, Set<string>>();
          for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
            const columnRows = yield* sql.unsafe<{ readonly name: string }>(
              `PRAGMA table_info(${quoted(table)})`,
            );
            if (columnRows.length === 0) continue;
            const columns = new Set(columnRows.map((row) => row.name));
            columnsByTable.set(table, columns);
            yield* sql.unsafe(`DELETE FROM ${quoted(table)} WHERE ${quoted("project_id")} = ?`, [
              input.targetProjectId,
            ]);
          }
          for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
            if (!Object.hasOwn(decoded.tables, table)) continue;
            const columns = columnsByTable.get(table);
            if (columns === undefined) continue;
            for (const row of decoded.tables[table] ?? []) {
              const fixed = yield* applyFixUps(sql, table, columns, row);
              yield* insertRow(sql, table, columns, input.targetProjectId, fixed);
            }
          }
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new ProjectKnowledgeStoreError({ operation: "import-snapshot", cause })),
        }),
      );
  },
);
