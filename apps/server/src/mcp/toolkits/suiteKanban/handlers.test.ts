import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import {
  EnvironmentId,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
  type ModelSelection,
  type ProjectId,
} from "@kcode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Schema from "effect/Schema";
import type { Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ControlPlane from "../../../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import type { KanbanSyncCard } from "../../../kanban/kanbanSync.ts";
import * as SuiteKanban from "../../../kanban/SuiteKanban.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import { drainIndex } from "../../../search/index.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as SuiteKanbanHandlers from "./handlers.ts";
import { SuiteKanbanToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const maestroThreadId = ThreadId.make("thread:maestro");

const scopeFor = (
  threadId: ThreadId,
  maestro = false,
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
  ...(maestro ? { maestro: true } : {}),
});

type HandlerServices =
  | SuiteService.SuiteService
  | SuiteMirror.SuiteMirror
  | ThreadManagementService.ThreadManagementService
  | SuiteKanban.SuiteKanban
  | ServerEnvironment.ServerEnvironmentIdentity
  | SqlClient.SqlClient
  | McpInvocationContext.McpInvocationContext;

const invokeAs = <Tools extends Record<string, Tool.Any>, Name extends keyof Tools & string>(
  built: Toolkit.WithHandler<Tools>,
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

const makeHarness = () => {
  const projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }> = [];
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const identity = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const projectService = Layer.mock(ProjectService.ProjectService)({
    getById: (projectId: ProjectId) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(projects.find((entry) => entry.projectId === projectId)),
      ) as never,
    create: (input: { readonly projectId: ProjectId }) =>
      Effect.sync(() => {
        projects.push({ projectId: input.projectId, deletedAt: null });
        return { id: input.projectId } as never;
      }),
  });
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: () => Effect.succeed({ sequence: 0 } as never),
    getThreadShell: (threadId: ThreadId) => Effect.succeed(liveThreadShell(threadId)),
  });
  const controlPlaneLayer = ControlPlane.layer.pipe(
    Layer.provide(
      Layer.merge(database, Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database))),
    ),
    Layer.provide(identity),
  );
  const suitesLayer = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-suite-kanban-search-test",
        stateDir: "/tmp/kcode-suite-kanban-search-test/userdata",
      } as never),
    ),
    Layer.provide(ServerSettings.layerTest({ defaultModelSelection: modelSelection })),
    Layer.provide(projectService),
    Layer.provide(threadService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(identity),
    Layer.provide(controlPlaneLayer),
    Layer.provide(NodeServices.layer),
  );
  const kanbanLayer = SuiteKanban.layer.pipe(
    Layer.provide(database),
    Layer.provide(suitesLayer),
    Layer.provide(controlPlaneLayer),
  );
  const services = Layer.mergeAll(
    database,
    suitesLayer,
    SuiteMirror.layer.pipe(Layer.provide(database), Layer.provide(threadService)),
    kanbanLayer,
    threadService,
    identity,
    Layer.succeed(
      McpInvocationContext.McpInvocationContext,
      scopeFor(ThreadId.make("thread:harness")),
    ),
    NodeServices.layer,
  );

  return {
    run: <A, E>(
      body: (tools: {
        readonly suites: SuiteService.SuiteService["Service"];
        readonly invoke: <Name extends keyof typeof SuiteKanbanToolkit.tools & string>(
          threadId: ThreadId,
          name: Name,
          params: Schema.Json,
        ) => Effect.Effect<unknown, never, HandlerServices>;
        readonly invokeMaestro: <Name extends keyof typeof SuiteKanbanToolkit.tools & string>(
          name: Name,
          params: Schema.Json,
        ) => Effect.Effect<unknown, never, HandlerServices>;
      }) => Effect.Effect<A, E, HandlerServices>,
    ) =>
      Effect.gen(function* () {
        const suites = yield* SuiteService.SuiteService;
        const kanban = yield* SuiteKanbanToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteKanbanHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        return yield* body({
          suites,
          invoke: (threadId, name, params) =>
            invokeAs(kanban, scopeFor(threadId), name, params) as never,
          invokeMaestro: (name, params) =>
            invokeAs(kanban, scopeFor(maestroThreadId, true), name, params) as never,
        });
      }).pipe(Effect.provide(services)),
  };
};

it.effect(
  "suite_kanban_search finds comment-only words, skips archived cards, and stays in Suite",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, invoke, invokeMaestro }) {
        const alpha = yield* suites.create({ title: "Alpha" });
        const beta = yield* suites.create({ title: "Beta" });

        const created = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_upsert", {
          title: "Ship the beta",
          description: "Prepare the launch.",
        });
        expect(created).toMatchObject({ created: true });

        const betaCreated = yield* invoke(beta.coordinatorThreadId, "suite_kanban_upsert", {
          title: "Other board work",
          description: "Unrelated.",
        });
        expect(betaCreated).toMatchObject({ created: true });

        const cardKey = (created as { cardKey: string }).cardKey;
        const betaKey = (betaCreated as { cardKey: string }).cardKey;
        yield* invoke(alpha.coordinatorThreadId, "suite_kanban_comment", {
          card: cardKey,
          body: "The quokka mascot arrives Thursday.",
        });
        yield* invoke(beta.coordinatorThreadId, "suite_kanban_comment", {
          card: betaKey,
          body: "A quokka lives here too.",
        });

        const searched = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
          query: "quokka",
        });
        expect(searched).toMatchObject({
          cards: [{ cardKey, snippet: expect.stringContaining("quokka") }],
        });
        expect((searched as { cards: Array<{ cardKey: string }> }).cards).toHaveLength(1);

        const maestroSearched = yield* invokeMaestro("suite_kanban_search", { query: "quokka" });
        const maestroCards = (
          maestroSearched as { cards: Array<{ cardKey: string; suiteSlug?: string }> }
        ).cards;
        expect(maestroCards.map((card) => card.suiteSlug).sort()).toEqual(["alpha", "beta"]);

        yield* invoke(alpha.coordinatorThreadId, "suite_kanban_upsert", {
          card: cardKey,
          archived: true,
        });
        const afterArchive = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
          query: "quokka",
        });
        expect(afterArchive).toEqual({ cards: [] });
      }),
    );
  },
);

it.effect(
  "suite_kanban_search finds late cards and late comments, and refuses other Suites and nonmembers",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, invoke, invokeMaestro }) {
        const alpha = yield* suites.create({ title: "Alpha" });
        const beta = yield* suites.create({ title: "Beta" });
        const sql = yield* SqlClient.SqlClient;
        const stampOf = (seconds: number) => {
          const minutes = Math.floor(seconds / 60);
          const rest = seconds % 60;
          const pad = (value: number) => String(value).padStart(2, "0");
          return `2026-01-02T00:${pad(minutes)}:${pad(rest)}.000Z`;
        };
        const insertCard = (
          id: string,
          suiteId: string,
          cardKey: string,
          seq: number,
          title: string,
          archivedAt: string | null,
          stamp: string,
        ) =>
          sql`
            INSERT INTO suite_kanban_cards (
              id, suite_id, card_key, seq, title, description, status, position, archived_at,
              created_by_thread_id, updated_by_thread_id, created_at, updated_at
            ) VALUES (
              ${id}, ${suiteId}, ${cardKey}, ${seq}, ${title}, 'Routine board work.', 'todo',
              ${seq}, ${archivedAt}, NULL, NULL, ${stamp}, ${stamp}
            )
          `;
        for (let index = 1; index <= 205; index += 1) {
          yield* insertCard(
            `filler-${index}`,
            alpha.id,
            `AL-${1000 + index}`,
            index,
            `Filler card ${index}`,
            null,
            stampOf(index),
          );
        }
        for (let index = 1; index <= 205; index += 1) {
          yield* sql`
            INSERT INTO suite_kanban_comments (
              id, suite_id, card_id, body, author_role, author_thread_id, created_at
            ) VALUES (
              ${`filler-comment-${index}`}, ${alpha.id}, 'filler-1',
              ${
                index < 205
                  ? `Routine note ${index} about board upkeep.`
                  : "The platypus sanctuary opens in June."
              },
              'member', NULL, ${stampOf(1000 + index)}
            )
          `;
        }
        yield* insertCard(
          "late-card",
          alpha.id,
          "AL-999",
          300,
          "Zebrafinch crossings",
          null,
          stampOf(2000),
        );
        yield* insertCard(
          "archived-card",
          alpha.id,
          "AL-998",
          301,
          "Zebrafinch archiveonlyword",
          stampOf(2001),
          stampOf(2001),
        );
        yield* insertCard(
          "beta-card",
          beta.id,
          "BE-001",
          1,
          "Zebrafinch elsewhere",
          null,
          stampOf(2002),
        );

        const late = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
          query: "zebrafinch",
        });
        expect(late).toMatchObject({
          cards: [{ id: "late-card", snippet: expect.stringContaining("Zebrafinch") }],
        });

        const lateComment = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
          query: "platypus",
        });
        const lateCommentCards = (lateComment as { cards: Array<{ id: string; snippet: string }> })
          .cards;
        expect(lateCommentCards.map((card) => card.id)).toEqual(["filler-1"]);
        expect(lateCommentCards[0]?.snippet).toContain("platypus");
        expect(lateCommentCards[0]?.snippet).not.toContain("Routine note 1");

        const archivedOnly = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
          query: "archiveonlyword",
        });
        expect(archivedOnly).toEqual({ cards: [] });

        const maestro = yield* invokeMaestro("suite_kanban_search", { query: "zebrafinch" });
        const maestroSlugs = (
          maestro as { cards: Array<{ id: string; suiteSlug?: string }> }
        ).cards.map((card) => `${card.id}:${card.suiteSlug}`);
        expect(maestroSlugs.sort()).toEqual(["beta-card:beta", "late-card:alpha"]);

        const foreign = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
          suite: "beta",
          query: "zebrafinch",
        });
        expect(foreign).toMatchObject({ code: "invalid_request" });

        const outsider = yield* invoke(ThreadId.make("thread:outsider"), "suite_kanban_search", {
          query: "zebrafinch",
        });
        expect(outsider).toMatchObject({ code: "capability_denied" });
      }),
    );
  },
);

it.effect("suite_kanban_search ranks exact hits first and finds semantic-only cards", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, invoke }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-01-02T00:00:00.000Z";
      yield* sql`
        INSERT INTO suite_kanban_cards (
          id, suite_id, card_key, seq, title, description, status, position, archived_at,
          created_by_thread_id, updated_by_thread_id, created_at, updated_at
        ) VALUES (
          'exact-card', ${alpha.id}, 'AL-001', 1, 'Invoice summary for April',
          'Finance paperwork.', 'todo', 0, NULL, NULL, NULL, ${at}, ${at}
        ), (
          'semantic-card', ${alpha.id}, 'AL-002', 2, 'Weekend bicycle maintenance',
          'A short guide.', 'todo', 1, NULL, NULL, NULL, ${at}, ${at}
        )
      `;
      yield* sql`
        INSERT INTO suite_kanban_comments (
          id, suite_id, card_id, body, author_role, author_thread_id, created_at
        ) VALUES (
          'unrelated-comment', ${alpha.id}, 'semantic-card',
          'Cooking pasta on Sundays with basil and garlic.', 'member', NULL, ${at}
        ), (
          'target-comment', ${alpha.id}, 'semantic-card',
          'we mend the bicycle chain every spring and oil it weekly', 'member', NULL, ${at}
        )
      `;
      yield* drainIndex();

      const exact = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
        query: "invoice",
      });
      expect((exact as { cards: Array<{ id: string }> }).cards[0]?.id).toBe("exact-card");

      const paraphrase = yield* invoke(alpha.coordinatorThreadId, "suite_kanban_search", {
        query: "how do i fix a squeaky bike drivetrain",
      });
      const cards = (paraphrase as { cards: Array<{ id: string; snippet: string }> }).cards;
      expect(cards.map((card) => card.id)).toContain("semantic-card");
      for (const card of cards) {
        expect(card.snippet).not.toContain("Cooking pasta");
      }
    }),
  );
});

it.effect(
  "suite_kanban_search on a mirror finds a late semantic-only comment and clips to it",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ invoke }) {
        const mirrors = yield* SuiteMirror.SuiteMirror;
        const mirrorThread = ThreadId.make("thread:mirror-member");
        const at = "2026-01-02T00:00:00.000Z";
        const cards: Array<KanbanSyncCard> = [];
        for (let index = 1; index <= 110; index += 1) {
          cards.push({
            id: `filler-${index}`,
            cardKey: `PK-${1000 + index}`,
            seq: index,
            title: `Filler card ${index}`,
            description: "Routine board work.",
            status: "todo",
            position: index,
            archivedAt: null,
            createdAt: at,
            updatedAt: at,
            artifacts: [],
            commentCount: 0,
            comments: [],
          });
        }
        cards.push({
          id: "mirror-target",
          cardKey: "PK-200",
          seq: 200,
          title: "Weekend maintenance notes",
          description: "A short guide.",
          status: "todo",
          position: 200,
          archivedAt: null,
          createdAt: at,
          updatedAt: at,
          artifacts: [],
          commentCount: 2,
          comments: [
            {
              id: "mirror-cooking",
              body: "Cooking pasta on Sundays with basil and garlic.",
              authorRole: "member",
              authorThreadId: null,
              createdAt: "2026-01-02T00:00:01.000Z",
            },
            {
              id: "mirror-mend",
              body: "we mend the bicycle chain every spring and oil it weekly",
              authorRole: "member",
              authorThreadId: null,
              createdAt: "2026-01-02T00:00:02.000Z",
            },
          ],
        });
        yield* mirrors.sync(
          {
            homeEnvironmentId: EnvironmentId.make("environment-home"),
            suiteId: SuiteId.make("suite:mirror-alpha"),
            suiteTitle: "Mirror Alpha",
            threadIds: [mirrorThread],
            artifacts: [],
            kanban: { revision: 1, prefix: "PK", snapshot: { cards, omittedCards: 0 } },
          },
          "link:mirror",
        );

        const searched = yield* invoke(mirrorThread, "suite_kanban_search", {
          query: "how do i fix a squeaky bike drivetrain",
        });
        const searchedCards = (searched as { cards: Array<{ id: string; snippet: string }> }).cards;
        expect(searchedCards.map((card) => card.id)).toContain("mirror-target");
        const target = searchedCards.find((card) => card.id === "mirror-target");
        expect(target?.snippet).toContain("mend the bicycle chain");
        expect(target?.snippet).not.toContain("Cooking pasta");
      }),
    );
  },
);
