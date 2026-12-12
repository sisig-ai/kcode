import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  readArtifactsByName,
  type SuiteArtifactStore,
} from "../mcp/toolkits/suiteArtifacts/store.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { drainIndex } from "./index.ts";
import { selectArtifactCandidateNames } from "./suiteArtifactSearch.ts";
import {
  fuseHits,
  mirrorSemanticHits,
  rankKanbanCards,
  searchSuite,
  type KanbanSearchDoc,
} from "./suiteSearch.ts";

const suiteRow = (sql: SqlClient.SqlClient, id: string, slug: string) =>
  sql`
    INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at)
    VALUES (${id}, ${slug}, ${slug}, '', ${`thread-${id}`}, '2026-01-01T00:00:00.000Z', NULL)
  `;

const memoryRow = (
  sql: SqlClient.SqlClient,
  suiteId: string,
  key: string,
  text: string,
  kind = "fact",
  origin = "member",
  updatedAt = "2026-01-02T00:00:00.000Z",
) =>
  sql`
    INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
    VALUES (${suiteId}, ${key}, ${text}, ${kind}, ${origin}, ${updatedAt})
  `;

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("suiteSearch", (it) => {
  it.effect("lexical memory search works with no semantic index, owner decisions first", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 152 });
      yield* suiteRow(sql, "suite-a", "alpha");
      yield* suiteRow(sql, "suite-b", "beta");
      yield* memoryRow(
        sql,
        "suite-a",
        "deploy-day",
        "Deploy on Tuesdays after the freeze.",
        "preference",
        "owner",
      );
      yield* memoryRow(
        sql,
        "suite-a",
        "deploy-checklist",
        "Tuesday deploy checklist and freeze notes.",
      );
      yield* memoryRow(sql, "suite-b", "deploy-day", "Deploy on Tuesdays in the other Suite.");

      const hits = yield* searchSuite({
        suiteId: "suite-a",
        domain: "memory",
        query: "deploy tuesdays freeze",
        limit: 5,
      });
      expect(hits.map((hit) => hit.id)).toEqual(["deploy-day", "deploy-checklist"]);
      expect(hits[0]?.ref).toBe("deploy-day");
      expect(hits[0]?.score).toBeGreaterThan(0);
    }),
  );

  it.effect("migrates to the semantic schema and finds a zero-overlap paraphrase in memory", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* memoryRow(
        sql,
        "suite-a",
        "password-help",
        "User forgot their password and needs help resetting login credentials to sign in",
      );
      yield* drainIndex();

      const paraphrase = yield* searchSuite({
        suiteId: "suite-a",
        domain: "memory",
        query: "unable to access my account locked out",
        limit: 5,
      });
      expect(paraphrase.map((hit) => hit.id)).toContain("password-help");

      const exact = yield* searchSuite({
        suiteId: "suite-a",
        domain: "memory",
        query: "password resetting credentials",
        limit: 5,
      });
      expect(exact[0]?.id).toBe("password-help");
    }),
  );

  it.effect("searches artifacts by name and content in one Suite only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-a', 'release-plan.md', '# Plan\n\nThe release date is Friday.', 1,
                '2026-01-02T00:00:00.000Z', NULL),
               ('suite-b', 'release-plan.md', '# Plan\n\nA different date entirely.', 1,
                '2026-01-02T00:00:00.000Z', NULL)
      `;
      const hits = yield* searchSuite({
        suiteId: "suite-a",
        domain: "artifact",
        query: "release friday",
        limit: 5,
      });
      expect(hits.map((hit) => hit.id)).toEqual(["release-plan.md"]);
      expect(hits[0]?.snippet).toContain("Friday");
    }),
  );

  it.effect("finds an older paraphrase Artifact past the first 100 names, exact hit first", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (let index = 0; index < 100; index += 1) {
        const name = `a${String(index).padStart(3, "0")}.md`;
        yield* sql`
          INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
          VALUES ('suite-a', ${name},
                  ${`Weekend ${index} on baking bread, garden herbs and soup recipes.`},
                  1, '2026-01-02T00:00:00.000Z', NULL)
        `;
      }
      yield* sql`
        INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-a', 'zzz-password-help.md',
                'User forgot their password and needs help resetting login credentials to sign in',
                1, '2025-06-01T00:00:00.000Z', NULL)
      `;
      yield* drainIndex();

      const paraphrase = yield* searchSuite({
        suiteId: "suite-a",
        domain: "artifact",
        query: "unable to access my account locked out",
        limit: 5,
      });
      expect(paraphrase.map((hit) => hit.id)).toContain("zzz-password-help.md");

      const exact = yield* searchSuite({
        suiteId: "suite-a",
        domain: "artifact",
        query: "password resetting credentials",
        limit: 5,
      });
      expect(exact[0]?.id).toBe("zzz-password-help.md");
    }),
  );

  it.effect("searches only enabled, active wiki pages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE suites SET wiki_enabled = 1 WHERE suite_id = 'suite-a'`;
      yield* sql`
        INSERT INTO wiki_pages (
          page_id, suite_id, slug, title, category, summary, body, revision, state,
          compiled_through, updated_at, updated_by, created_at
        ) VALUES (
          'page-1', 'suite-a', 'merge-policy', 'Merge policy', 'decisions', 'Fridays only',
          '# Merge policy\n\nNever merge on Fridays; the quokka deploy train leaves first.', 1, 'active',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'run-1', '2026-01-01T00:00:00.000Z'
        ), (
          'page-2', 'suite-a', 'old-policy', 'Old policy', 'decisions', 'Superseded',
          '# Old policy\n\nThe quokka rule used to be different.', 1, 'superseded',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'run-1', '2026-01-01T00:00:00.000Z'
        )
      `;
      const hits = yield* searchSuite({
        suiteId: "suite-a",
        domain: "wiki",
        query: "quokka merge fridays",
        limit: 5,
      });
      expect(hits.map((hit) => hit.id)).toEqual(["merge-policy"]);

      yield* sql`UPDATE suites SET wiki_enabled = 0 WHERE suite_id = 'suite-a'`;
      const off = yield* searchSuite({
        suiteId: "suite-a",
        domain: "wiki",
        query: "quokka merge",
        limit: 5,
      });
      expect(off).toEqual([]);
      yield* sql`UPDATE suites SET wiki_enabled = 1 WHERE suite_id = 'suite-a'`;
    }),
  );

  it.effect("finds Kanban cards by comment-only words and excludes archived cards", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO suite_kanban_cards (
          id, suite_id, card_key, seq, title, description, status, position, archived_at,
          created_by_thread_id, updated_by_thread_id, created_at, updated_at
        ) VALUES (
          'card-1', 'suite-a', 'AL-001', 1, 'Ship the beta', 'Prepare the launch.', 'todo', 0, NULL,
          NULL, NULL, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
        ), (
          'card-2', 'suite-a', 'AL-002', 2, 'Old quokka work', 'Archived notes.', 'done', 0,
          '2026-01-03T00:00:00.000Z', NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO suite_kanban_comments (id, suite_id, card_id, body, author_role, author_thread_id, created_at)
        VALUES ('comment-1', 'suite-a', 'card-1', 'The quokka mascot arrives Thursday.', 'member', NULL,
                '2026-01-02T00:00:00.000Z')
      `;
      const hits = yield* searchSuite({
        suiteId: "suite-a",
        domain: "kanban",
        query: "quokka",
        limit: 5,
      });
      expect(hits.map((hit) => hit.id)).toEqual(["card-1"]);
      expect(hits[0]?.ref).toBe("AL-001");
      expect(hits[0]?.snippet).toContain("quokka");
    }),
  );

  it.effect("missing semantic data gives lexical results without an error", () =>
    Effect.gen(function* () {
      const hits = yield* searchSuite({
        suiteId: "suite-a",
        domain: "artifact",
        query: "words no artifact holds anywhere",
        limit: 5,
      });
      expect(hits).toEqual([]);
    }),
  );
});

it("rankKanbanCards weighs title over comments over description", () => {
  const doc = (patch: Partial<KanbanSearchDoc>): KanbanSearchDoc => ({
    id: "card-x",
    cardKey: "AL-009",
    title: "Unrelated title",
    status: "todo",
    description: "Unrelated description",
    updatedAt: "2026-01-02T00:00:00.000Z",
    comments: [],
    ...patch,
  });
  const ranked = rankKanbanCards(
    [
      doc({ id: "desc", description: "the invoice arrived" }),
      doc({ id: "comment", comments: [{ body: "invoice discussed" }] }),
      doc({ id: "title", title: "Invoice summary" }),
      doc({ id: "none", title: "Cooking pasta" }),
    ],
    "invoice",
  );
  expect(ranked.map((entry) => entry.doc.id)).toEqual(["title", "comment", "desc"]);
});

it("fuseHits keeps lexical order, dedups, and appends semantic-only hits", () => {
  expect(fuseHits(["a", "b"], [], 5).map((hit) => hit.id)).toEqual(["a", "b"]);
  const fused = fuseHits(
    ["a", "b"],
    [
      { id: "b", score: 0.9 },
      { id: "c", score: 0.8 },
    ],
    5,
  );
  expect(fused.map((hit) => hit.id)).toEqual(["a", "b", "c"]);
  expect(new Set(fused.map((hit) => hit.id)).size).toBe(fused.length);
});

const fillerSummaries = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    name: `a${String(index).padStart(3, "0")}.md`,
    updatedAt: "2026-01-02T00:00:00.000Z",
  }));

it("selectArtifactCandidateNames keeps exact name matches first and reserves a semantic slot past the cap", () => {
  const summaries = [
    ...fillerSummaries(100),
    { name: "zzz-account-help.md", updatedAt: "2025-06-01T00:00:00.000Z" },
    { name: "zzz-password-reset.md", updatedAt: "2025-01-01T00:00:00.000Z" },
  ];
  const selected = selectArtifactCandidateNames({
    summaries,
    query: "password reset",
    semantic: [{ id: "zzz-account-help.md", score: 0.9 }],
    cap: 100,
    semanticReserve: 10,
  });
  expect(selected).toHaveLength(100);
  expect(selected[0]).toBe("zzz-password-reset.md");
  expect(selected).toContain("zzz-account-help.md");
  expect(selected).toContain("a000.md");
  expect(selected).not.toContain("a099.md");
});

it("selectArtifactCandidateNames reserves nothing for below-floor semantic hits", () => {
  const summaries = [
    ...Array.from({ length: 100 }, (_, index) => ({
      name: `matchword-${String(index).padStart(3, "0")}.md`,
      updatedAt: "2026-01-02T00:00:00.000Z",
    })),
    { name: "zzz-semantic-only.md", updatedAt: "2025-06-01T00:00:00.000Z" },
  ];
  const selected = selectArtifactCandidateNames({
    summaries,
    query: "matchword",
    semantic: [{ id: "zzz-semantic-only.md", score: 0.1 }],
    cap: 100,
    semanticReserve: 10,
  });
  expect(selected).toHaveLength(100);
  expect(selected).not.toContain("zzz-semantic-only.md");
});

it("selectArtifactCandidateNames falls back to list order when semantic data is missing", () => {
  const selected = selectArtifactCandidateNames({
    summaries: fillerSummaries(105),
    query: "absentword",
    semantic: [],
    cap: 100,
  });
  expect(selected).toHaveLength(100);
  expect(selected[0]).toBe("a000.md");
  expect(selected.at(-1)).toBe("a099.md");
  expect(selected).not.toContain("a100.md");
});

it("selectArtifactCandidateNames drops stale semantic ids and duplicates", () => {
  const summaries = [
    ...fillerSummaries(101),
    { name: "zzz-target.md", updatedAt: "2025-06-01T00:00:00.000Z" },
  ];
  const selected = selectArtifactCandidateNames({
    summaries,
    query: "absentword",
    semantic: [
      { id: "ghost.md", score: 0.95 },
      { id: "zzz-target.md", score: 0.01 },
      { id: "zzz-target.md", score: 0.31 },
    ],
    cap: 100,
  });
  expect(selected).toContain("zzz-target.md");
  expect(selected).not.toContain("ghost.md");
  expect(new Set(selected).size).toBe(selected.length);
});

it.effect("readArtifactsByName reads only the selected names, at most the cap", () =>
  Effect.gen(function* () {
    const summaries = [
      ...fillerSummaries(101).map((summary) => ({
        ...summary,
        revision: 1,
        updatedByThreadId: null,
        size: 4,
      })),
      {
        name: "zzz-target.md",
        updatedAt: "2025-06-01T00:00:00.000Z",
        revision: 1,
        updatedByThreadId: null,
        size: 4,
      },
    ];
    const reads: Array<string> = [];
    const store: SuiteArtifactStore = {
      list: () => Effect.succeed(summaries),
      read: (name) =>
        Effect.sync(() => {
          reads.push(name);
          const summary = summaries.find((entry) => entry.name === name);
          return summary === undefined
            ? Option.none()
            : Option.some({ ...summary, content: "body" });
        }),
      write: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
    };
    const selected = selectArtifactCandidateNames({
      summaries,
      query: "absentword",
      semantic: [{ id: "zzz-target.md", score: 0.9 }],
      cap: 100,
    });
    const { artifacts, requested } = yield* readArtifactsByName(store, selected);
    expect(requested).toBe(100);
    expect(reads).toHaveLength(100);
    expect(reads).toContain("zzz-target.md");
    expect(artifacts.map((artifact) => artifact.name)).toContain("zzz-target.md");
    expect(summaries.length - requested).toBe(2);
  }),
);

it.effect("mirrorSemanticHits ranks an in-process paraphrase over unrelated text", () =>
  Effect.gen(function* () {
    const hits = yield* mirrorSemanticHits({
      query: "locked out cannot log in forgot credentials",
      passages: [
        {
          id: "password",
          text: "User forgot their password and needs help resetting login credentials to sign in",
        },
        {
          id: "cake",
          text: "Chocolate cake recipe needs flour sugar cocoa butter and eggs to bake",
        },
      ],
      limit: 2,
    });
    expect(hits[0]?.id).toBe("password");
    expect(hits[0]?.offset).toBe(0);
  }),
);
