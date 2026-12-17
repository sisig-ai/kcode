import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { drainIndex, semanticHits, type Encoder } from "./index.ts";
import { passagesOf } from "./indexText.ts";

const SYNONYMS = new Map<string, string>([
  ["ship", "release"],
  ["ships", "release"],
  ["mend", "fix"],
  ["mends", "fix"],
  ["photograph", "picture"],
]);

const hashOf = (token: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < token.length; index++) {
    hash = Math.imul(hash ^ token.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash;
};

const fakeEncoder: Encoder = {
  embed(text: string): Float32Array {
    const vector = new Float32Array(256);
    for (const token of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const canonical = SYNONYMS.get(token) ?? token;
      vector[hashOf(canonical) % 256] = (vector[hashOf(canonical) % 256] ?? 0) + 1;
    }
    let norm = 0;
    for (const value of vector) norm += value * value;
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let index = 0; index < vector.length; index++) vector[index] = vector[index]! / norm;
    }
    return vector;
  },
};

const at = "2026-01-01T00:00:00.000Z";

// rankPassages carries passageKey at runtime; the public SemanticHit type does not declare it.
const passageKeyOf = (hit: unknown): string | undefined =>
  hit !== null &&
  typeof hit === "object" &&
  "passageKey" in hit &&
  typeof hit.passageKey === "string" &&
  hit.passageKey !== ""
    ? hit.passageKey
    : undefined;

const seedSuite = Effect.fn("SemanticCoverageTest.seedSuite")(function* (
  sql: SqlClient.SqlClient,
  suiteId: string,
) {
  yield* sql`
    INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
    VALUES (${suiteId}, ${suiteId}, ${`slug-${suiteId}`}, '', ${`coord-${suiteId}`}, ${at}, NULL, 1)
  `;
});

const seedProject = Effect.fn("SemanticCoverageTest.seedProject")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, ${projectId}, '/tmp/project', '[]', ${at}, ${at})
  `;
  yield* sql`
    INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
    VALUES (${projectId}, 1, 'off', ${at})
  `;
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("semantic index coverage", (it) => {
  it("chunks past the former 128-chunk cap, tail included, with and without whitespace", () => {
    const spaced = passagesOf(
      "chunk",
      `${"filler words here ".repeat(6000)}unique needle tail`,
      null,
      null,
    );
    assert.isTrue(spaced.length > 128, `chunks ${spaced.length}`);
    assert.include(spaced.at(-1)?.text ?? "", "unique needle tail");

    const solid = passagesOf("chunk", `${"a".repeat(90_000)}needle`, null, null);
    assert.isTrue(solid.length > 128, `chunks ${solid.length}`);
    assert.isTrue((solid.at(-1)?.offset ?? 0) > 84_000, `offset ${solid.at(-1)?.offset}`);
    assert.include(solid.at(-1)?.text ?? "", "needle");
  });

  it.effect(
    "indexes long tails, seeks every page, chunks kanban descriptions and keys comment hits",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* seedSuite(sql, "suite-cov-long");
        yield* sql`
          INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
          VALUES ('suite-cov-long', 'long-tail',
                  ${`${"filler words here ".repeat(5000)}we mend the bicycle chain`},
                  'fact', 'coordinator', ${at})
        `;
        yield* seedSuite(sql, "suite-cov-page");
        for (let index = 0; index < 300; index++) {
          yield* sql`
            INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
            VALUES ('suite-cov-page', ${`mem-${String(index).padStart(3, "0")}`},
                    ${`ordinary note ${index} about gardening tools`},
                    'fact', 'coordinator', ${at})
          `;
        }
        yield* sql`
          INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
          VALUES ('suite-cov-page', 'zzz-target', 'we ship on tuesday mornings',
                  'fact', 'coordinator', ${at})
        `;
        yield* seedSuite(sql, "suite-cov-kanban");
        yield* sql`
          INSERT INTO suite_kanban_cards (
            id, suite_id, card_key, seq, title, description, status, position, archived_at,
            created_at, updated_at
          ) VALUES (
            'card-cov-1', 'suite-cov-kanban', 'COV-1', 1, 'Weekly notes',
            ${`${"ordinary description words ".repeat(60)}we mend the bicycle chain every spring`},
            'todo', 0, NULL, ${at}, ${at}
          )
        `;
        yield* sql`
          INSERT INTO suite_kanban_cards (
            id, suite_id, card_key, seq, title, description, status, position, archived_at,
            created_at, updated_at
          ) VALUES (
            'card-cov-2', 'suite-cov-kanban', 'COV-2', 2, 'Office supplies',
            'order spinach and paper towels', 'todo', 1, NULL, ${at}, ${at}
          )
        `;
        yield* sql`
          INSERT INTO suite_kanban_comments (id, suite_id, card_id, body, author_role, created_at)
          VALUES ('comment-cov-2', 'suite-cov-kanban', 'card-cov-2',
                  'photograph the harbor lantern at dawn', 'member', ${at})
        `;
        yield* drainIndex(fakeEncoder);

        const longTail = yield* semanticHits(
          { query: "fix bicycle", domain: "memory", suiteId: "suite-cov-long", limit: 10 },
          fakeEncoder,
        );
        assert.deepStrictEqual(
          longTail.map((hit) => hit.id),
          ["long-tail"],
        );
        assert.isTrue((longTail[0]?.offset ?? 0) > 84_000, `offset ${longTail[0]?.offset}`);

        const lastPage = yield* semanticHits(
          { query: "release tuesday", domain: "memory", suiteId: "suite-cov-page", limit: 10 },
          fakeEncoder,
        );
        assert.include(
          lastPage.map((hit) => hit.id),
          "zzz-target",
        );

        const description = yield* semanticHits(
          { query: "fix bicycle", domain: "kanban", suiteId: "suite-cov-kanban", limit: 10 },
          fakeEncoder,
        );
        assert.deepStrictEqual(
          description.map((hit) => hit.id),
          ["card-cov-1"],
        );
        assert.isTrue((description[0]?.offset ?? 0) > 700, `offset ${description[0]?.offset}`);
        assert.isTrue(
          (passageKeyOf(description[0]) ?? "").startsWith("chunk:"),
          `passageKey ${passageKeyOf(description[0])}`,
        );

        const title = yield* semanticHits(
          { query: "weekly notes", domain: "kanban", suiteId: "suite-cov-kanban", limit: 10 },
          fakeEncoder,
        );
        assert.deepStrictEqual(
          title.map((hit) => hit.id),
          ["card-cov-1"],
        );
        assert.strictEqual(passageKeyOf(title[0]), "head");

        const comment = yield* semanticHits(
          { query: "picture harbor", domain: "kanban", suiteId: "suite-cov-kanban", limit: 10 },
          fakeEncoder,
        );
        assert.deepStrictEqual(
          comment.map((hit) => hit.id),
          ["card-cov-2"],
        );
        assert.strictEqual(passageKeyOf(comment[0]), "comment:comment-cov-2:0");
      }),
  );

  it.effect("indexes project memory, Artifacts and wiki pages under the project id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = "project-cov";
      yield* seedProject(sql, projectId);
      yield* sql`
        INSERT INTO project_memories (project_id, key, text, kind, origin, updated_at)
        VALUES (${projectId}, 'long-tail',
                ${`${"filler words here ".repeat(5000)}we mend the bicycle chain`},
                'fact', 'member', ${at})
      `;
      yield* sql`
        INSERT INTO project_artifacts (project_id, name, content, revision, updated_at)
        VALUES (${projectId}, 'parser-notes.md',
                'when the parser drops lines, mend the tokenizer loop', 1, ${at})
      `;
      yield* sql`
        INSERT INTO project_wiki_pages
          (project_id, page_id, slug, title, category, summary, body, revision, state,
           compiled_through, updated_at, updated_by, created_at)
        VALUES (${projectId}, 'page-cov', 'release-guide', 'Release guide', 'guide',
                'how releases ship', 'every release ships after the full test suite passes',
                1, 'active', ${at}, ${at}, 'seed', ${at})
      `;
      yield* drainIndex(fakeEncoder);

      const domains = yield* sql<{ readonly domain: string; readonly suiteId: string }>`
        SELECT DISTINCT domain, suite_id AS "suiteId" FROM semantic_passages
        WHERE suite_id = ${projectId}
        ORDER BY domain
      `;
      assert.deepStrictEqual(
        domains.map((row) => row.domain),
        ["project_artifact", "project_memory", "project_wiki"],
      );
      assert.isTrue(domains.every((row) => row.suiteId === projectId));

      const memory = yield* semanticHits(
        { query: "fix bicycle", domain: "project_memory", suiteId: projectId, limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        memory.map((hit) => hit.id),
        ["long-tail"],
      );
      assert.isTrue((memory[0]?.offset ?? 0) > 84_000, `offset ${memory[0]?.offset}`);
      const artifact = yield* semanticHits(
        { query: "fix tokenizer", domain: "project_artifact", suiteId: projectId, limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        artifact.map((hit) => hit.id),
        ["parser-notes.md"],
      );
      const wiki = yield* semanticHits(
        { query: "release guide", domain: "project_wiki", suiteId: projectId, limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        wiki.map((hit) => hit.id),
        ["release-guide"],
      );
    }),
  );
});
