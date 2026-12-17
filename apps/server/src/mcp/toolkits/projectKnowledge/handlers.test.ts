import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";
import type { Toolkit } from "effect/ai";

import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as ProjectKnowledge from "../../../projectKnowledge/ProjectKnowledge.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectKnowledgeHandlers from "./handlers.ts";
import { ProjectKnowledgeToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");
const providerInstanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:alpha");
const otherProjectId = ProjectId.make("project:beta");
const threadId = ThreadId.make("thread:worker");

type Built = Toolkit.WithHandler<typeof ProjectKnowledgeToolkit.tools>;

type HandlerServices =
  | ProjectKnowledge.ProjectKnowledge
  | SqlClient.SqlClient
  | ThreadManagementService.ThreadManagementService
  | McpInvocationContext.McpInvocationContext;

const scopeFor = (
  project:
    | {
        readonly projectId: ProjectId;
        readonly title: string;
        readonly directTurn?: true;
      }
    | undefined,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `thread:${threadId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: {
    threadId,
    providerSessionId: `provider-session:${threadId}`,
    providerInstanceId,
  },
  client: undefined,
  ...(project === undefined ? {} : { project }),
});

const projectScope = (
  id: ProjectId = projectId,
  options: { readonly title?: string; readonly directTurn?: true } = {},
) => ({
  projectId: id,
  title: options.title ?? id,
  ...(options.directTurn === true ? { directTurn: true as const } : {}),
});

const invoke = <Name extends keyof typeof ProjectKnowledgeToolkit.tools & string>(
  built: Built,
  scope: McpInvocationContext.McpInvocationScope,
  name: Name,
  params: Schema.Json,
) =>
  built.handle(name, params).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((chunks) => chunks.at(-1)?.result),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );

const seedProject = (sql: SqlClient.SqlClient, id: ProjectId, title: string) => sql`
  INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
  VALUES (
    ${id}, ${title}, ${`/tmp/${id}`}, '[]',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
  )
`;

const makeHarness = () => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const knowledge = ProjectKnowledge.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, migrations)),
    Layer.provide(database),
  );
  const services = Layer.mergeAll(
    database,
    migrations,
    knowledge,
    McpToolAccessTestkit.liveThreadsLayer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, scopeFor(projectScope())),
  );
  const run = <A, E>(
    body: (tools: Built, sql: SqlClient.SqlClient) => Effect.Effect<A, E, HandlerServices>,
  ) =>
    Effect.gen(function* () {
      const built = yield* ProjectKnowledgeToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectKnowledgeHandlers.layer).pipe(
            Layer.provide(services),
          ),
        ),
      );
      const sql = yield* SqlClient.SqlClient;
      return yield* body(built, sql);
    }).pipe(Effect.provide(services));
  return { run };
};

it.effect("project memory tools write, read, search, recall and forget one project's facts", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools, sql) {
      yield* seedProject(sql, projectId, "Alpha");
      const scope = scopeFor(projectScope(projectId, { title: "Alpha" }));

      expect(
        yield* invoke(tools, scope, "project_memory_write", {
          key: "Package-Manager",
          text: "pnpm only; npm breaks the lockfile.",
          kind: "project",
        }),
      ).toMatchObject({
        entry: {
          key: "package-manager",
          text: "pnpm only; npm breaks the lockfile.",
          kind: "project",
          origin: "member",
          updatedByThreadId: threadId,
        },
        total: 1,
      });
      expect(
        yield* invoke(tools, scope, "project_memory_write", {
          key: "tab-style",
          text: "Use tabs for indentation.",
        }),
      ).toMatchObject({ entry: { key: "tab-style", origin: "member" }, total: 2 });

      expect(yield* invoke(tools, scope, "project_memory_read", {})).toEqual({
        project: { title: "Alpha" },
        entries: [
          expect.objectContaining({ key: "package-manager", origin: "member" }),
          expect.objectContaining({ key: "tab-style", origin: "member" }),
        ],
      });
      expect(
        yield* invoke(tools, scope, "project_memory_read", { all: true, limit: 1, offset: 1 }),
      ).toMatchObject({ entries: [{ key: "tab-style" }] });
      expect(yield* invoke(tools, scope, "project_memory_search", { query: "pnpm" })).toEqual({
        entries: [expect.objectContaining({ key: "package-manager" })],
      });
      expect(yield* invoke(tools, scope, "project_recall", { query: "pnpm" })).toMatchObject({
        results: [{ source: "memory", ref: "package-manager" }],
      });
      expect(
        yield* invoke(tools, scope, "project_memory_forget", { key: "package-manager" }),
      ).toEqual({ removed: true, total: 1 });
      expect(yield* invoke(tools, scope, "project_memory_read", {})).toMatchObject({
        entries: [expect.objectContaining({ key: "tab-style" })],
      });
      expect(yield* invoke(tools, scope, "project_memory_search", { query: "pnpm" })).toEqual({
        entries: [],
      });
    }),
  );
});

it.effect(
  "a preference is the user's decision only on a direct turn, and members propose changes to it",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools, sql) {
        yield* seedProject(sql, projectId, "Alpha");
        const direct = scopeFor(projectScope(projectId, { title: "Alpha", directTurn: true }));
        const member = scopeFor(projectScope(projectId, { title: "Alpha" }));

        expect(
          yield* invoke(tools, direct, "project_memory_write", {
            key: "merge-policy",
            text: "Never merge on Fridays.",
            kind: "preference",
          }),
        ).toMatchObject({
          entry: { key: "merge-policy", origin: "owner", kind: "preference" },
        });
        expect(
          yield* invoke(tools, member, "project_memory_write", {
            key: "spaces",
            text: "Use two spaces.",
            kind: "preference",
          }),
        ).toMatchObject({ entry: { key: "spaces", origin: "member" } });

        const proposal = yield* invoke(tools, member, "project_memory_write", {
          key: "merge-policy",
          text: "Merge on Fridays after review.",
          kind: "preference",
        });
        expect(proposal).toMatchObject({
          entry: { key: "merge-policy-proposal", origin: "member" },
          total: 3,
        });
        expect((proposal as { readonly note: string }).note).toContain(
          '"merge-policy" is the user\'s decision',
        );
        expect((proposal as { readonly note: string }).note).toContain("merge-policy-proposal");

        const read = yield* invoke(tools, member, "project_memory_read", { all: true });
        const entries = (
          read as {
            readonly entries: ReadonlyArray<{
              readonly key: string;
              readonly text: string;
              readonly origin: string;
            }>;
          }
        ).entries;
        expect(entries.find((entry) => entry.key === "merge-policy")).toMatchObject({
          text: "Never merge on Fridays.",
          origin: "owner",
        });
        expect(entries.find((entry) => entry.key === "merge-policy-proposal")).toMatchObject({
          text: "Merge on Fridays after review.",
          origin: "member",
        });

        for (const scope of [member, direct]) {
          expect(
            yield* invoke(tools, scope, "project_memory_forget", { key: "merge-policy" }),
          ).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining('"merge-policy" is the user\'s decision'),
          });
        }
        expect(
          yield* invoke(tools, member, "project_memory_search", { query: "fridays" }),
        ).toMatchObject({
          entries: [
            expect.objectContaining({ key: "merge-policy", text: "Never merge on Fridays." }),
            expect.objectContaining({ key: "merge-policy-proposal" }),
          ],
        });
      }),
    );
  },
);

it.effect("project artifact tools round-trip and refuse a stale expectedRevision", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools, sql) {
      yield* seedProject(sql, projectId, "Alpha");
      const scope = scopeFor(projectScope(projectId, { title: "Alpha" }));

      const written = yield* invoke(tools, scope, "project_artifact_write", {
        name: "design.md",
        content: "# Auth design\n\nUse short-lived tokens.",
      });
      expect(written).toMatchObject({
        name: "design.md",
        revision: 1,
        updatedByThreadId: threadId,
      });
      expect("content" in (written as object)).toBe(false);
      expect(yield* invoke(tools, scope, "project_artifact_list", {})).toEqual({
        artifacts: [expect.objectContaining({ name: "design.md", revision: 1 })],
      });
      expect(
        yield* invoke(tools, scope, "project_artifact_read", { name: "design.md" }),
      ).toMatchObject({
        name: "design.md",
        revision: 1,
        content: "# Auth design\n\nUse short-lived tokens.",
      });
      expect(
        yield* invoke(tools, scope, "project_artifact_search", { query: "tokens" }),
      ).toMatchObject({
        artifacts: [{ name: "design.md", revision: 1 }],
      });
      expect(yield* invoke(tools, scope, "project_recall", { query: "tokens" })).toMatchObject({
        results: [expect.objectContaining({ source: "artifact", ref: "design.md" })],
      });

      expect(
        yield* invoke(tools, scope, "project_artifact_write", {
          name: "design.md",
          content: "# Auth design\n\nRotate refresh tokens.",
          expectedRevision: 1,
        }),
      ).toMatchObject({ name: "design.md", revision: 2 });
      const conflict = yield* invoke(tools, scope, "project_artifact_write", {
        name: "design.md",
        content: "# Auth design\n\nLost edit.",
        expectedRevision: 1,
      });
      expect(conflict).toMatchObject({ code: "invalid_request" });
      expect((conflict as { readonly message: string }).message).toContain("now revision 2");
      expect((conflict as { readonly message: string }).message).toContain("expectedRevision 2");
      expect(
        yield* invoke(tools, scope, "project_artifact_read", { name: "design.md" }),
      ).toMatchObject({
        revision: 2,
        content: "# Auth design\n\nRotate refresh tokens.",
      });

      expect(yield* invoke(tools, scope, "project_artifact_delete", { name: "design.md" })).toEqual(
        {
          removed: true,
        },
      );
      expect(
        yield* invoke(tools, scope, "project_artifact_read", { name: "design.md" }),
      ).toMatchObject({ code: "invalid_request", message: "No artifact named 'design.md'." });
      expect(yield* invoke(tools, scope, "project_artifact_list", {})).toEqual({ artifacts: [] });
    }),
  );
});

it.effect("two projects and a Suite with the same key stay separate", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools, sql) {
      yield* seedProject(sql, projectId, "Alpha");
      yield* seedProject(sql, otherProjectId, "Beta");
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
        VALUES ('suite-one', 'shared-key', 'Suite fact.', 'fact', 'member', '2026-01-01T00:00:00.000Z')
      `;
      const alpha = scopeFor(projectScope(projectId, { title: "Alpha" }));
      const beta = scopeFor(projectScope(otherProjectId, { title: "Beta" }));

      yield* invoke(tools, alpha, "project_memory_write", {
        key: "shared-key",
        text: "Project Alpha fact.",
      });
      yield* invoke(tools, beta, "project_memory_write", {
        key: "shared-key",
        text: "Project Beta fact.",
      });
      yield* invoke(tools, alpha, "project_artifact_write", {
        name: "notes.md",
        content: "# Alpha notes",
      });

      expect(yield* invoke(tools, alpha, "project_memory_read", {})).toMatchObject({
        entries: [expect.objectContaining({ key: "shared-key", text: "Project Alpha fact." })],
      });
      expect(yield* invoke(tools, beta, "project_memory_read", {})).toMatchObject({
        entries: [expect.objectContaining({ key: "shared-key", text: "Project Beta fact." })],
      });
      expect(yield* invoke(tools, alpha, "project_memory_search", { query: "fact" })).toEqual({
        entries: [expect.objectContaining({ key: "shared-key", text: "Project Alpha fact." })],
      });
      expect(yield* invoke(tools, alpha, "project_memory_search", { query: "Suite" })).toEqual({
        entries: [],
      });
      expect(yield* invoke(tools, beta, "project_artifact_list", {})).toEqual({ artifacts: [] });
      expect(
        yield* invoke(tools, beta, "project_artifact_read", { name: "notes.md" }),
      ).toMatchObject({ code: "invalid_request", message: "No artifact named 'notes.md'." });

      expect(yield* invoke(tools, alpha, "project_memory_forget", { key: "shared-key" })).toEqual({
        removed: true,
        total: 0,
      });
      expect(yield* invoke(tools, beta, "project_memory_read", {})).toMatchObject({
        entries: [expect.objectContaining({ text: "Project Beta fact." })],
      });
      const suiteRows = yield* sql<{ readonly text: string }>`
        SELECT text FROM suite_memories WHERE suite_id = 'suite-one' AND key = 'shared-key'
      `;
      expect(suiteRows).toEqual([{ text: "Suite fact." }]);
    }),
  );
});

it.effect("calling a project tool without project scope is refused", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools) {
      const unscoped = scopeFor(undefined);
      const calls = [
        ["project_recall", { query: "x" }],
        ["project_memory_read", {}],
        ["project_memory_search", { query: "x" }],
        ["project_memory_write", { key: "k", text: "v" }],
        ["project_memory_forget", { key: "k" }],
        ["project_artifact_list", {}],
        ["project_artifact_read", { name: "a.md" }],
        ["project_artifact_search", { query: "x" }],
        ["project_artifact_write", { name: "a.md", content: "x" }],
        ["project_artifact_delete", { name: "a.md" }],
      ] as const;
      for (const [name, params] of calls) {
        expect(yield* invoke(tools, unscoped, name, params)).toMatchObject({
          code: "capability_denied",
          message:
            "This tool is only available to threads in a project with project knowledge enabled.",
        });
      }
    }),
  );
});
