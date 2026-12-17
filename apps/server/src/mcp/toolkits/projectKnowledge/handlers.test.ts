import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  SUITES_PROJECT_ID,
  ThreadId,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";
import type { Toolkit } from "effect/ai";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectKnowledge from "../../../projectKnowledge/ProjectKnowledge.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { loadEncoder, MODEL_ID, quantize } from "../../../search/encoder.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import * as ProjectWiki from "../../../wiki/ProjectWiki.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectKnowledgeHandlers from "./handlers.ts";
import { ProjectKnowledgeToolkit, type ProjectWikiIndexResult } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");
const providerInstanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:alpha");
const otherProjectId = ProjectId.make("project:beta");
const threadId = ThreadId.make("thread:worker");
const maestroThreadId = ThreadId.make("thread:maestro");

type Built = Toolkit.WithHandler<typeof ProjectKnowledgeToolkit.tools>;

type HandlerServices =
  | ProjectKnowledge.ProjectKnowledge
  | ProjectWiki.ProjectWiki
  | ProjectStore.ProjectStoreV2
  | ServerSettings.ServerSettingsService
  | ManagedProjectFolders.ManagedProjectFolders
  | SqlClient.SqlClient
  | ThreadManagementService.ThreadManagementService
  | McpInvocationContext.McpInvocationContext;

const scopeFor = (
  project:
    | {
        readonly projectId: ProjectId;
        readonly title: string;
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

const maestroScopeFor = (
  options: { readonly projectKnowledgeEnabled?: boolean } = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `thread:${maestroThreadId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: {
    threadId: maestroThreadId,
    providerSessionId: `provider-session:${maestroThreadId}`,
    providerInstanceId,
  },
  client: undefined,
  maestro: true,
  projectKnowledgeEnabled: options.projectKnowledgeEnabled ?? true,
});

const projectScope = (id: ProjectId = projectId, options: { readonly title?: string } = {}) => ({
  projectId: id,
  title: options.title ?? id,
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

const seedProject = (
  sql: SqlClient.SqlClient,
  id: ProjectId,
  title: string,
  options: { readonly deleted?: boolean } = {},
) => sql`
  INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
  VALUES (
    ${id}, ${title}, ${`/tmp/${id}`}, '[]',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    ${options.deleted === true ? "2026-01-02T00:00:00.000Z" : null}
  )
`;

const seedWikiPage = (
  sql: SqlClient.SqlClient,
  id: ProjectId,
  input: {
    readonly slug: string;
    readonly title: string;
    readonly category: string;
    readonly body: string;
    readonly quote: string;
    readonly enabled?: boolean;
  },
) => {
  const at = "2026-01-01T00:00:00.000Z";
  return Effect.gen(function* () {
    yield* sql`
      INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
      VALUES (${id}, ${input.enabled === false ? 0 : 1}, 'off', ${at})
      ON CONFLICT (project_id) DO UPDATE SET wiki_enabled = excluded.wiki_enabled
    `;
    yield* sql`
      INSERT INTO project_wiki_pages
        (project_id, page_id, slug, title, category, summary, body, revision, state,
         compiled_through, updated_at, updated_by, created_at)
      VALUES (
        ${id}, ${`page-${input.slug}`}, ${input.slug}, ${input.title}, ${input.category},
        ${input.quote}, ${input.body}, 1, 'active', ${at}, ${at}, 'seed', ${at}
      )
    `;
    yield* sql`
      INSERT INTO project_wiki_claims
        (project_id, claim_id, run_id, source_kind, source_ref, source_version, source_origin,
         source_at, unit, unit_hash, quote, text, target_slug, target_title, target_category,
         state, page_id, marker, drop_reason, quote_state, created_at)
      VALUES (
        ${id}, ${`claim-${input.slug}`}, 'run-seed', 'memory', 'seed', 'v1', 'member',
        ${at}, NULL, ${`hash-${input.slug}`}, ${input.quote}, ${input.quote}, ${input.slug},
        NULL, NULL, 'applied', ${`page-${input.slug}`}, 's1', NULL, 'valid', ${at}
      )
    `;
  });
};

const seedWikiSemanticPassage = Effect.fn("ProjectKnowledgeTest.seedWikiSemanticPassage")(
  function* (sql: SqlClient.SqlClient, id: ProjectId, slug: string, query: string) {
    const at = "2026-01-01T00:00:00.000Z";
    const encoder = yield* Effect.promise(() => loadEncoder());
    if (encoder === null) return yield* Effect.die("search model did not load");
    const vector = quantize(encoder.embed(query));
    yield* sql`
      DELETE FROM semantic_pending
      WHERE domain = 'project_wiki' AND suite_id = ${id} AND item_id = ${slug}
    `;
    yield* sql`
      INSERT INTO semantic_passages
        (domain, suite_id, item_id, passage_key, source_hash, body_offset, vector, model_id, updated_at)
      VALUES (
        'project_wiki', ${id}, ${slug}, 'head', ${`hash-${slug}`}, 0,
        ${vector}, ${MODEL_ID}, ${at}
      )
    `;
  },
);

const makeHarness = (
  options: {
    readonly scratch?: ReadonlySet<ProjectId>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  } = {},
) => {
  const scratch = options.scratch ?? new Set<ProjectId>();
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const base = Layer.merge(database, migrations);
  const projectStore = ProjectStore.layer.pipe(Layer.provide(base));
  const knowledge = ProjectKnowledge.layer.pipe(Layer.provide(Layer.mergeAll(base, projectStore)));
  const settings = ServerSettings.layerTest(
    options.settings ?? { projectKnowledge: { enabled: true } },
  );
  const directTurns = new Set<ThreadId>();
  const projections = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    listActiveThreads: () => Effect.succeed([]),
    getThreadProjection: () => Effect.succeed(null),
    getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
      if (!directTurns.has(threadId)) {
        return Effect.succeed(fields.includes("runs") ? { runs: [] } : { messages: [] });
      }
      return Effect.succeed(
        fields.includes("runs")
          ? {
              runs: [
                {
                  id: "run:1",
                  threadId,
                  ordinal: 1,
                  status: "running",
                  userMessageId: MessageId.make("message:owner"),
                },
              ],
            }
          : {
              messages: [
                {
                  id: MessageId.make("message:owner"),
                  createdBy: "user",
                },
              ],
            },
      );
    },
  } as never);
  const providers = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed([]),
  } as never);
  const managedFolders = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    isScratchProject: (id: ProjectId) => Effect.succeed(scratch.has(id)),
    scratchProjectState: (id: ProjectId) =>
      Effect.succeed(scratch.has(id) ? ("scratch" as const) : ("not-scratch" as const)),
  } as never);
  const textGeneration = Layer.succeed(TextGeneration.TextGeneration, {
    generateAdvice: () => Effect.succeed({ advice: "" }),
  } as never);
  const wiki = ProjectWiki.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        migrations,
        settings,
        projectStore,
        knowledge,
        projections,
        providers,
        managedFolders,
        textGeneration,
      ),
    ),
  );
  const services = Layer.mergeAll(
    base,
    projectStore,
    settings,
    managedFolders,
    knowledge,
    wiki,
    projections,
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
    }).pipe(Effect.provide(services), Effect.scoped);
  return { run, directTurns };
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
        const direct = scopeFor(projectScope(projectId, { title: "Alpha" }));
        const member = scopeFor(projectScope(projectId, { title: "Alpha" }));

        harness.directTurns.add(threadId);
        expect(
          yield* invoke(tools, direct, "project_memory_write", {
            key: "merge-policy",
            text: "Never merge on Fridays.",
            kind: "preference",
          }),
        ).toMatchObject({
          entry: { key: "merge-policy", origin: "owner", kind: "preference" },
        });
        harness.directTurns.delete(threadId);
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

it.effect(
  "project wiki tools index, read, search and recall a seeded wiki and answer when off",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools, sql) {
        yield* seedProject(sql, projectId, "Alpha");
        const at = "2026-01-01T00:00:00.000Z";
        yield* sql`
        INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
        VALUES (${projectId}, 1, 'off', ${at})
      `;
        yield* sql`
        INSERT INTO project_wiki_pages
          (project_id, page_id, slug, title, category, summary, body, revision, state,
           compiled_through, updated_at, updated_by, created_at)
        VALUES (
          ${projectId}, 'page-build', 'build-and-test', 'Build and test', 'runbooks',
          'Run the test suite.', ${"# Build and test\n\nRun the test suite. [^s1]"}, 1, 'active',
          ${at}, ${at}, 'seed', ${at}
        )
      `;
        yield* sql`
        INSERT INTO project_wiki_claims
          (project_id, claim_id, run_id, source_kind, source_ref, source_version, source_origin,
           source_at, unit, unit_hash, quote, text, target_slug, target_title, target_category,
           state, page_id, marker, drop_reason, quote_state, created_at)
        VALUES (
          ${projectId}, 'claim-1', 'run-seed', 'memory', 'test-setup', 'v1', 'member',
          ${at}, NULL, 'hash-1', 'Run the test suite.', 'Run the test suite.', 'build-and-test',
          NULL, NULL, 'applied', 'page-build', 's1', NULL, 'valid', ${at}
        )
      `;
        const scope = scopeFor(projectScope(projectId, { title: "Alpha" }));

        const index = yield* invoke(tools, scope, "project_wiki_index", { category: "runbooks" });
        expect(index).toMatchObject({
          enabled: true,
          pages: [expect.objectContaining({ slug: "build-and-test", category: "runbooks" })],
        });
        const page = yield* invoke(tools, scope, "project_wiki_read", {
          slug: "build-and-test",
        });
        expect(page).toMatchObject({
          slug: "build-and-test",
          body: expect.stringContaining("Run the test suite."),
          citations: [
            expect.objectContaining({
              marker: "s1",
              quote: "Run the test suite.",
              sourceRef: "test-setup",
            }),
          ],
        });
        expect(
          yield* invoke(tools, scope, "project_wiki_search", { query: "test suite" }),
        ).toMatchObject({
          enabled: true,
          results: [expect.objectContaining({ slug: "build-and-test" })],
        });
        expect(
          yield* invoke(tools, scope, "project_recall", { query: "test suite" }),
        ).toMatchObject({
          results: [expect.objectContaining({ source: "wiki", ref: "build-and-test" })],
        });

        yield* sql`UPDATE project_knowledge SET wiki_enabled = 0 WHERE project_id = ${projectId}`;
        expect(yield* invoke(tools, scope, "project_wiki_index", {})).toMatchObject({
          enabled: false,
          pages: [],
          note: expect.stringContaining("project"),
        });
        expect(yield* invoke(tools, scope, "project_wiki_search", { query: "test" })).toMatchObject(
          {
            enabled: false,
            results: [],
            note: expect.stringContaining("project"),
          },
        );
        expect(
          yield* invoke(tools, scope, "project_wiki_read", { slug: "build-and-test" }),
        ).toMatchObject({
          code: "invalid_request",
          message: "The wiki is off for this project.",
        });
      }),
    );
  },
);

it.effect(
  "Maestro reads and writes project memory and Artifacts across projects by id and title",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools, sql) {
        yield* seedProject(sql, projectId, "Alpha");
        yield* seedProject(sql, otherProjectId, "Beta");
        const maestro = maestroScopeFor();

        expect(
          yield* invoke(tools, maestro, "project_memory_write", {
            project: projectId,
            key: "alpha-fact",
            text: "Alpha fact.",
            kind: "project",
          }),
        ).toMatchObject({
          entry: {
            key: "alpha-fact",
            text: "Alpha fact.",
            origin: "member",
            updatedByThreadId: maestroThreadId,
          },
          total: 1,
        });
        expect(
          yield* invoke(tools, maestro, "project_memory_write", {
            project: "beta",
            key: "beta-fact",
            text: "Beta fact.",
          }),
        ).toMatchObject({
          entry: {
            key: "beta-fact",
            text: "Beta fact.",
            origin: "member",
            updatedByThreadId: maestroThreadId,
          },
          total: 1,
        });
        expect(
          yield* invoke(tools, maestro, "project_memory_read", { project: "alpha" }),
        ).toMatchObject({
          project: { title: "Alpha" },
          entries: [expect.objectContaining({ key: "alpha-fact", text: "Alpha fact." })],
        });
        expect(
          yield* invoke(tools, maestro, "project_memory_read", { project: otherProjectId }),
        ).toMatchObject({
          project: { title: "Beta" },
          entries: [expect.objectContaining({ key: "beta-fact", text: "Beta fact." })],
        });
        expect(
          yield* invoke(tools, maestro, "project_memory_search", {
            project: "Alpha",
            query: "fact",
          }),
        ).toMatchObject({
          entries: [expect.objectContaining({ key: "alpha-fact" })],
        });

        expect(
          yield* invoke(tools, maestro, "project_artifact_write", {
            project: "Alpha",
            name: "design.md",
            content: "# Alpha design",
          }),
        ).toMatchObject({
          name: "design.md",
          revision: 1,
          updatedByThreadId: maestroThreadId,
        });
        expect(
          yield* invoke(tools, maestro, "project_artifact_read", {
            project: projectId,
            name: "design.md",
          }),
        ).toMatchObject({ name: "design.md", content: "# Alpha design" });
        expect(
          yield* invoke(tools, maestro, "project_artifact_list", { project: otherProjectId }),
        ).toEqual({ artifacts: [] });

        harness.directTurns.add(maestroThreadId);
        expect(
          yield* invoke(tools, maestro, "project_memory_write", {
            project: otherProjectId,
            key: "beta-policy",
            text: "Never merge on Fridays.",
            kind: "preference",
          }),
        ).toMatchObject({
          entry: { key: "beta-policy", origin: "owner", updatedByThreadId: maestroThreadId },
        });
        harness.directTurns.delete(maestroThreadId);
        expect(
          yield* invoke(tools, maestro, "project_memory_write", {
            project: otherProjectId,
            key: "beta-style",
            text: "Use two spaces.",
            kind: "preference",
          }),
        ).toMatchObject({ entry: { key: "beta-style", origin: "member" } });
      }),
    );
  },
);

it.effect("Maestro project refs must be eligible, unambiguous and present", () => {
  const duplicateOne = ProjectId.make("project:dup-one");
  const duplicateTwo = ProjectId.make("project:dup-two");
  const deletedId = ProjectId.make("project:deleted");
  const scratchId = ProjectId.make("project:scratch");
  const harness = makeHarness({ scratch: new Set([scratchId]) });
  return harness.run(
    Effect.fnUntraced(function* (tools, sql) {
      yield* seedProject(sql, duplicateOne, "Alpha");
      yield* seedProject(sql, duplicateTwo, "alpha");
      yield* seedProject(sql, projectId, "Beta");
      yield* seedProject(sql, deletedId, "Gamma", { deleted: true });
      yield* seedProject(sql, scratchId, "Scratch");
      yield* seedProject(sql, MAESTRO_PROJECT_ID, "Maestro");
      yield* seedProject(sql, SUITES_PROJECT_ID, "Suites");
      const maestro = maestroScopeFor();

      expect(
        yield* invoke(tools, maestro, "project_memory_read", { project: "beta" }),
      ).toMatchObject({ project: { title: "Beta" } });
      const ambiguous = yield* invoke(tools, maestro, "project_memory_read", { project: "ALPHA" });
      expect(ambiguous).toMatchObject({ code: "invalid_request" });
      expect((ambiguous as { readonly message: string }).message).toContain(duplicateOne);
      expect((ambiguous as { readonly message: string }).message).toContain(duplicateTwo);
      for (const project of ["Missing", "Gamma", "Scratch"]) {
        const refused = yield* invoke(tools, maestro, "project_memory_read", { project });
        expect(refused, project).toMatchObject({ code: "invalid_request" });
        expect((refused as { readonly message: string }).message, project).toContain(
          "kcode_project_list",
        );
      }
      for (const project of ["maestro", "suites"]) {
        const refused = yield* invoke(tools, maestro, "project_memory_read", { project });
        expect(refused, project).toMatchObject({
          code: "invalid_request",
          message: `No eligible project matches "${project}". Call kcode_project_list for a project's id or title.`,
        });
      }
      const missing = yield* invoke(tools, maestro, "project_memory_read", {});
      expect(missing).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("Pass project"),
      });
      const settingOff = maestroScopeFor({ projectKnowledgeEnabled: false });
      expect(
        yield* invoke(tools, settingOff, "project_memory_read", { project: "Beta" }),
      ).toMatchObject({
        code: "capability_denied",
        message:
          "This tool is only available to threads in a project with project knowledge enabled.",
      });
      expect(yield* invoke(tools, settingOff, "project_memory_read", {})).toMatchObject({
        code: "capability_denied",
      });
    }),
  );
});

it.effect(
  "Maestro cross-project wiki index and search cover only eligible wiki-enabled projects and label results",
  () => {
    const scratchId = ProjectId.make("project:scratch");
    const deletedId = ProjectId.make("project:deleted");
    const disabledId = ProjectId.make("project:disabled");
    const harness = makeHarness({ scratch: new Set([scratchId]) });
    return harness.run(
      Effect.fnUntraced(function* (tools, sql) {
        yield* seedProject(sql, projectId, "Alpha");
        yield* seedProject(sql, otherProjectId, "Beta");
        yield* seedProject(sql, disabledId, "Gamma");
        yield* seedProject(sql, scratchId, "Scratch");
        yield* seedProject(sql, deletedId, "Deleted", { deleted: true });
        yield* seedWikiPage(sql, projectId, {
          slug: "release-plan",
          title: "Release plan",
          category: "decisions",
          body: "# Release plan\n\nShip on Tuesdays. [^s1]",
          quote: "Ship on Tuesdays.",
        });
        yield* seedWikiPage(sql, otherProjectId, {
          slug: "package-manager",
          title: "Package manager",
          category: "decisions",
          body: "# Package manager\n\nUse pnpm. [^s1]",
          quote: "Use pnpm.",
        });
        yield* seedWikiPage(sql, disabledId, {
          slug: "hidden",
          title: "Hidden",
          category: "decisions",
          body: "# Hidden\n\nShip on Thursdays. [^s1]",
          quote: "Ship on Thursdays.",
          enabled: false,
        });
        yield* seedWikiPage(sql, scratchId, {
          slug: "scratch",
          title: "Scratch",
          category: "decisions",
          body: "# Scratch\n\nShip on Fridays. [^s1]",
          quote: "Ship on Fridays.",
        });
        yield* seedWikiPage(sql, deletedId, {
          slug: "deleted",
          title: "Deleted",
          category: "decisions",
          body: "# Deleted\n\nShip on Saturdays. [^s1]",
          quote: "Ship on Saturdays.",
        });
        const maestro = maestroScopeFor();

        const index = yield* invoke(tools, maestro, "project_wiki_index", {});
        expect(index).toMatchObject({
          enabled: true,
          projects: expect.arrayContaining([
            expect.objectContaining({ id: projectId, title: "Alpha", pageCount: 1 }),
            expect.objectContaining({ id: otherProjectId, title: "Beta", pageCount: 1 }),
          ]),
          pages: expect.arrayContaining([
            expect.objectContaining({
              slug: "release-plan",
              project: { id: projectId, title: "Alpha" },
            }),
            expect.objectContaining({
              slug: "package-manager",
              project: { id: otherProjectId, title: "Beta" },
            }),
          ]),
        });
        const indexResult = index as ProjectWikiIndexResult;
        expect(indexResult.projects?.map((project) => project.id)).toEqual([
          projectId,
          otherProjectId,
        ]);
        expect(indexResult.pages.map((page) => page.slug).sort()).toEqual([
          "package-manager",
          "release-plan",
        ]);

        const search = yield* invoke(tools, maestro, "project_wiki_search", { query: "ship" });
        expect(search).toMatchObject({
          enabled: true,
          results: [
            expect.objectContaining({
              slug: "release-plan",
              project: { id: projectId, title: "Alpha" },
            }),
          ],
        });
        const pnpm = yield* invoke(tools, maestro, "project_wiki_search", { query: "pnpm" });
        expect(pnpm).toMatchObject({
          enabled: true,
          results: [
            expect.objectContaining({
              slug: "package-manager",
              project: { id: otherProjectId, title: "Beta" },
            }),
          ],
        });
        const withRef = yield* invoke(tools, maestro, "project_wiki_search", {
          project: "beta",
          query: "pnpm",
        });
        expect(withRef).toMatchObject({
          enabled: true,
          results: [expect.objectContaining({ slug: "package-manager" })],
        });
      }),
    );
  },
);

it.effect(
  "Maestro cross-project wiki search ranks hits across projects and notes matches left out",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools, sql) {
        yield* seedProject(sql, projectId, "Alpha");
        yield* seedProject(sql, otherProjectId, "Beta");
        yield* seedWikiPage(sql, projectId, {
          slug: "alpha-weak",
          title: "Alpha notes",
          category: "decisions",
          body: "# Alpha notes\n\nSolar appears once here. [^s1]",
          quote: "Weak mention.",
        });
        yield* seedWikiPage(sql, otherProjectId, {
          slug: "beta-strong",
          title: "Solar guide",
          category: "decisions",
          body: "# Solar guide\n\nSolar power for every building. [^s1]",
          quote: "Solar power for every building.",
        });
        yield* seedWikiSemanticPassage(sql, otherProjectId, "beta-strong", "solar");
        const maestro = maestroScopeFor();

        const ranked = yield* invoke(tools, maestro, "project_wiki_search", { query: "solar" });
        expect(ranked).toMatchObject({
          enabled: true,
          results: [
            expect.objectContaining({
              slug: "beta-strong",
              project: { id: otherProjectId, title: "Beta" },
            }),
            expect.objectContaining({
              slug: "alpha-weak",
              project: { id: projectId, title: "Alpha" },
            }),
          ],
        });
        yield* sql`
          DELETE FROM semantic_passages
          WHERE domain = 'project_wiki' AND suite_id = ${otherProjectId}
        `;

        for (let index = 0; index < 11; index += 1) {
          yield* seedWikiPage(sql, projectId, {
            slug: `quokka-alpha-${index}`,
            title: `Quokka Alpha ${index}`,
            category: "decisions",
            body: `# Quokka Alpha ${index}\n\nNotes. [^s1]`,
            quote: "Notes.",
          });
        }
        for (let index = 0; index < 10; index += 1) {
          yield* seedWikiPage(sql, otherProjectId, {
            slug: `quokka-beta-${index}`,
            title: `Quokka Beta ${index}`,
            category: "decisions",
            body: `# Quokka Beta ${index}\n\nNotes. [^s1]`,
            quote: "Notes.",
          });
        }
        const omitted = yield* invoke(tools, maestro, "project_wiki_search", { query: "quokka" });
        expect(omitted).toMatchObject({
          enabled: true,
          note: "1 more match is left out; pass project to narrow it.",
        });
        expect((omitted as { readonly results: ReadonlyArray<unknown> }).results).toHaveLength(20);
      }),
    );
  },
);

it.effect(
  "Maestro cross-project wiki search ranks a lexical-only project on the fused score scale",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools, sql) {
        yield* seedProject(sql, projectId, "Alpha");
        yield* seedProject(sql, otherProjectId, "Beta");
        yield* seedWikiPage(sql, projectId, {
          slug: "alpha-solar",
          title: "Solar",
          category: "decisions",
          body: "# Solar\n\nAlpha note. [^s1]",
          quote: "Alpha note.",
        });
        for (let index = 0; index < 19; index += 1) {
          yield* seedWikiPage(sql, projectId, {
            slug: `alpha-weak-${index}`,
            title: `Solar note ${index}`,
            category: "decisions",
            body: `# Note ${index}\n\nNotes. [^s1]`,
            quote: "Notes.",
          });
        }
        yield* seedWikiPage(sql, otherProjectId, {
          slug: "beta-solar",
          title: "Solar guide",
          category: "decisions",
          body: "# Solar guide\n\nSolar power for every building. [^s1]",
          quote: "Solar power for every building.",
        });
        yield* seedWikiSemanticPassage(sql, otherProjectId, "beta-solar", "solar");
        const maestro = maestroScopeFor();

        const ranked = yield* invoke(tools, maestro, "project_wiki_search", { query: "solar" });
        expect(ranked).toMatchObject({ enabled: true });
        const results = (ranked as { readonly results: ReadonlyArray<unknown> }).results;
        expect(results).toHaveLength(20);
        expect(results.slice(0, 2)).toMatchObject([
          {
            slug: "beta-solar",
            project: { id: otherProjectId, title: "Beta" },
          },
          {
            slug: "alpha-solar",
            project: { id: projectId, title: "Alpha" },
          },
        ]);
      }),
    );
  },
);

it.effect("a project thread reaches only its own project by id or title", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools, sql) {
      yield* seedProject(sql, projectId, "Alpha");
      yield* seedProject(sql, otherProjectId, "Beta");
      const alpha = scopeFor(projectScope(projectId, { title: "Alpha" }));
      const beta = scopeFor(projectScope(otherProjectId, { title: "Beta" }));
      yield* invoke(tools, beta, "project_memory_write", {
        key: "beta-fact",
        text: "Beta fact.",
      });

      expect(
        yield* invoke(tools, alpha, "project_memory_read", { project: "alpha" }),
      ).toMatchObject({ project: { title: "Alpha" }, entries: [] });
      expect(
        yield* invoke(tools, alpha, "project_memory_read", { project: projectId }),
      ).toMatchObject({ project: { title: "Alpha" }, entries: [] });
      for (const project of [otherProjectId, "beta"]) {
        expect(
          yield* invoke(tools, alpha, "project_memory_read", { project }),
          String(project),
        ).toMatchObject({
          code: "invalid_request",
          message: "A project thread can only use its own project; omit project.",
        });
      }
      expect(
        yield* invoke(tools, alpha, "project_artifact_list", { project: "Beta" }),
      ).toMatchObject({ code: "invalid_request" });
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
        ["project_wiki_index", {}],
        ["project_wiki_read", { slug: "build-and-test" }],
        ["project_wiki_search", { query: "x" }],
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
