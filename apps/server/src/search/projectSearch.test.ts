import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { drainIndex, semanticHits, type Encoder } from "./index.ts";
import {
  projectRecall,
  searchProjectArtifacts,
  searchProjectMemory,
  searchProjectWiki,
} from "./projectSearch.ts";
import { searchSuite } from "./suiteSearch.ts";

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

const seedProject = Effect.fn("ProjectSearchTest.seedProject")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  wikiEnabled = true,
) {
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, ${projectId}, '/tmp/project', '[]', ${at}, ${at})
  `;
  if (wikiEnabled) {
    yield* sql`
      INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
      VALUES (${projectId}, 1, 'off', ${at})
    `;
  }
});

const seedMemory = Effect.fn("ProjectSearchTest.seedMemory")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: string;
    readonly key: string;
    readonly text: string;
    readonly kind?: string;
    readonly origin?: string;
    readonly updatedAt?: string;
  },
) {
  yield* sql`
    INSERT INTO project_memories (project_id, key, text, kind, origin, updated_at)
    VALUES (${input.projectId}, ${input.key}, ${input.text}, ${input.kind ?? "fact"},
            ${input.origin ?? "member"}, ${input.updatedAt ?? at})
  `;
});

const seedArtifact = Effect.fn("ProjectSearchTest.seedArtifact")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: string;
    readonly name: string;
    readonly content: string;
    readonly updatedAt?: string;
  },
) {
  yield* sql`
    INSERT INTO project_artifacts (project_id, name, content, revision, updated_at)
    VALUES (${input.projectId}, ${input.name}, ${input.content}, 1, ${input.updatedAt ?? at})
  `;
});

const seedWikiPage = Effect.fn("ProjectSearchTest.seedWikiPage")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: string;
    readonly pageId: string;
    readonly slug: string;
    readonly title: string;
    readonly summary: string;
    readonly body: string;
    readonly updatedAt?: string;
  },
) {
  yield* sql`
    INSERT INTO project_wiki_pages
      (project_id, page_id, slug, title, category, summary, body, revision, state,
       compiled_through, updated_at, updated_by, created_at)
    VALUES (${input.projectId}, ${input.pageId}, ${input.slug}, ${input.title}, 'guide',
            ${input.summary}, ${input.body}, 1, 'active', ${at}, ${input.updatedAt ?? at},
            'seed', ${at})
  `;
});

const projectPassageCounts = (sql: SqlClient.SqlClient, projectId: string) =>
  sql<{ readonly domain: string; readonly n: number }>`
    SELECT domain, count(*) AS n
    FROM semantic_passages
    WHERE suite_id = ${projectId}
      AND domain IN ('project_memory', 'project_artifact', 'project_wiki')
    GROUP BY domain
    ORDER BY domain
  `;

const passagesOf = (sql: SqlClient.SqlClient, projectId: string, domain: string) =>
  sql<{ readonly n: number }>`
    SELECT count(*) AS n FROM semantic_passages
    WHERE suite_id = ${projectId} AND domain = ${domain}
  `.pipe(Effect.map((rows) => rows[0]?.n ?? 0));

const idsOf = (
  projectId: string,
  domain: "project_memory" | "project_artifact" | "project_wiki",
  query: string,
) =>
  semanticHits({ query, domain, suiteId: projectId, limit: 10 }, fakeEncoder).pipe(
    Effect.map((hits) => hits.map((hit) => hit.id)),
  );

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("project search", (it) => {
  it.effect("indexes, updates and deletes project memory, Artifacts and wiki pages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const projectId = "project-index";
      yield* seedProject(sql, projectId);
      yield* seedMemory(sql, {
        projectId,
        key: "release-cadence",
        text: "we ship only on tuesday mornings",
      });
      yield* seedArtifact(sql, {
        projectId,
        name: "parser-notes.md",
        content: "when the parser drops lines, mend the tokenizer loop",
      });
      yield* seedWikiPage(sql, {
        projectId,
        pageId: "page-index-1",
        slug: "release-guide",
        title: "Release guide",
        summary: "how releases ship",
        body: "every release ships after the full test suite passes",
      });
      yield* drainIndex(fakeEncoder);

      const counts = yield* projectPassageCounts(sql, projectId);
      assert.deepStrictEqual(
        counts.map((row) => row.domain),
        ["project_artifact", "project_memory", "project_wiki"],
      );
      for (const row of counts) assert.isAbove(row.n, 0);
      const suiteIds = yield* sql<{ readonly suiteId: string }>`
        SELECT DISTINCT suite_id AS "suiteId" FROM semantic_passages
        WHERE suite_id = ${projectId}
      `;
      assert.deepStrictEqual(
        suiteIds.map((row) => row.suiteId),
        [projectId],
      );

      assert.deepStrictEqual(yield* idsOf(projectId, "project_memory", "release tuesday"), [
        "release-cadence",
      ]);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_artifact", "fix tokenizer"), [
        "parser-notes.md",
      ]);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_wiki", "release guide"), [
        "release-guide",
      ]);

      yield* sql`
        UPDATE project_memories SET text = 'mend the bicycle chain'
        WHERE project_id = ${projectId} AND key = 'release-cadence'
      `;
      yield* sql`
        UPDATE project_artifacts SET content = 'mend the bicycle chain'
        WHERE project_id = ${projectId} AND name = 'parser-notes.md'
      `;
      yield* sql`
        UPDATE project_wiki_pages
        SET title = 'Bicycle guide', summary = 'mend the bicycle', body = 'mend the bicycle chain'
        WHERE project_id = ${projectId} AND slug = 'release-guide'
      `;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_memory", "release tuesday"), []);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_memory", "fix bicycle"), [
        "release-cadence",
      ]);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_artifact", "fix bicycle"), [
        "parser-notes.md",
      ]);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_wiki", "fix bicycle"), [
        "release-guide",
      ]);

      yield* sql`DELETE FROM project_memories WHERE project_id = ${projectId}`;
      yield* sql`DELETE FROM project_artifacts WHERE project_id = ${projectId}`;
      yield* sql`DELETE FROM project_wiki_pages WHERE project_id = ${projectId}`;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* projectPassageCounts(sql, projectId), []);
    }),
  );

  it.effect("applies project deletion, restore, wiki toggle and page state eligibility", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = "project-eligibility";
      yield* seedProject(sql, projectId);
      yield* seedMemory(sql, { projectId, key: "mem-elig", text: "ship on tuesday" });
      yield* seedArtifact(sql, { projectId, name: "art-elig.md", content: "ship on tuesday" });
      yield* seedWikiPage(sql, {
        projectId,
        pageId: "page-elig-1",
        slug: "wiki-elig",
        title: "Release guide",
        summary: "ship on tuesday",
        body: "ship on tuesday",
      });
      yield* drainIndex(fakeEncoder);
      assert.lengthOf(yield* projectPassageCounts(sql, projectId), 3);

      yield* sql`
        UPDATE projection_projects SET deleted_at = ${at} WHERE project_id = ${projectId}
      `;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* projectPassageCounts(sql, projectId), []);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_memory", "release tuesday"), []);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_artifact", "release tuesday"), []);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_wiki", "release tuesday"), []);

      yield* sql`
        UPDATE projection_projects SET deleted_at = NULL WHERE project_id = ${projectId}
      `;
      yield* drainIndex(fakeEncoder);
      assert.lengthOf(yield* projectPassageCounts(sql, projectId), 3);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_memory", "release tuesday"), [
        "mem-elig",
      ]);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_artifact", "release tuesday"), [
        "art-elig.md",
      ]);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_wiki", "release tuesday"), [
        "wiki-elig",
      ]);

      yield* sql`UPDATE project_knowledge SET wiki_enabled = 0 WHERE project_id = ${projectId}`;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(
        (yield* projectPassageCounts(sql, projectId)).map((row) => row.domain),
        ["project_artifact", "project_memory"],
      );
      assert.deepStrictEqual(yield* idsOf(projectId, "project_wiki", "release tuesday"), []);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_memory", "release tuesday"), [
        "mem-elig",
      ]);

      yield* sql`UPDATE project_knowledge SET wiki_enabled = 1 WHERE project_id = ${projectId}`;
      yield* drainIndex(fakeEncoder);
      assert.equal(yield* passagesOf(sql, projectId, "project_wiki"), 2);
      yield* sql`
        UPDATE project_wiki_pages SET state = 'superseded'
        WHERE project_id = ${projectId} AND slug = 'wiki-elig'
      `;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_wiki", "release tuesday"), []);
      yield* sql`
        UPDATE project_wiki_pages SET state = 'active'
        WHERE project_id = ${projectId} AND slug = 'wiki-elig'
      `;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* idsOf(projectId, "project_wiki", "release tuesday"), [
        "wiki-elig",
      ]);
    }),
  );

  it.effect("re-indexes a teleported project copy under its own project id without leakage", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sourceId = "project-teleport-src";
      const targetId = "project-teleport-dst";
      yield* seedProject(sql, sourceId);
      yield* seedMemory(sql, { projectId: sourceId, key: "shared-key", text: "ship on tuesday" });
      yield* seedArtifact(sql, {
        projectId: sourceId,
        name: "shared.md",
        content: "ship on tuesday",
      });
      yield* seedWikiPage(sql, {
        projectId: sourceId,
        pageId: "shared-page",
        slug: "shared-slug",
        title: "Release guide",
        summary: "ship on tuesday",
        body: "ship on tuesday",
      });
      yield* drainIndex(fakeEncoder);
      const sourceCounts = yield* projectPassageCounts(sql, sourceId);
      assert.lengthOf(sourceCounts, 3);

      yield* sql`
        INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
        SELECT ${targetId}, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
        FROM projection_projects WHERE project_id = ${sourceId}
      `;
      yield* sql`
        INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
        SELECT ${targetId}, wiki_enabled, wiki_schedule, updated_at
        FROM project_knowledge WHERE project_id = ${sourceId}
      `;
      yield* sql`
        INSERT INTO project_memories
          (project_id, key, text, kind, origin, updated_at, updated_by_thread_id)
        SELECT ${targetId}, key, text, kind, origin, updated_at, updated_by_thread_id
        FROM project_memories WHERE project_id = ${sourceId}
      `;
      yield* sql`
        INSERT INTO project_artifacts
          (project_id, name, content, revision, updated_at, updated_by_thread_id)
        SELECT ${targetId}, name, content, revision, updated_at, updated_by_thread_id
        FROM project_artifacts WHERE project_id = ${sourceId}
      `;
      yield* sql`
        INSERT INTO project_wiki_pages
          (project_id, page_id, slug, title, category, summary, body, revision, state,
           compiled_through, updated_at, updated_by, created_at)
        SELECT ${targetId}, page_id, slug, title, category, summary, body, revision, state,
               compiled_through, updated_at, updated_by, created_at
        FROM project_wiki_pages WHERE project_id = ${sourceId}
      `;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* projectPassageCounts(sql, targetId), sourceCounts);

      yield* sql`
        UPDATE project_memories SET text = 'garden hose on the porch' WHERE project_id = ${sourceId}
      `;
      yield* sql`
        UPDATE project_artifacts SET content = 'garden hose on the porch' WHERE project_id = ${sourceId}
      `;
      yield* sql`
        UPDATE project_wiki_pages
        SET title = 'Garden guide', summary = 'garden hose', body = 'garden hose on the porch'
        WHERE project_id = ${sourceId}
      `;
      yield* sql`
        UPDATE project_memories SET text = 'mend the bicycle chain' WHERE project_id = ${targetId}
      `;
      yield* sql`
        UPDATE project_artifacts SET content = 'mend the bicycle chain' WHERE project_id = ${targetId}
      `;
      yield* sql`
        UPDATE project_wiki_pages
        SET title = 'Bicycle guide', summary = 'mend the bicycle', body = 'mend the bicycle chain'
        WHERE project_id = ${targetId}
      `;
      yield* drainIndex(fakeEncoder);

      for (const domain of ["project_memory", "project_artifact", "project_wiki"] as const) {
        assert.deepStrictEqual(yield* idsOf(sourceId, domain, "garden hose"), [
          domain === "project_memory"
            ? "shared-key"
            : domain === "project_artifact"
              ? "shared.md"
              : "shared-slug",
        ]);
        assert.deepStrictEqual(yield* idsOf(sourceId, domain, "fix bicycle"), []);
        assert.deepStrictEqual(yield* idsOf(targetId, domain, "garden hose"), []);
        assert.deepStrictEqual(yield* idsOf(targetId, domain, "fix bicycle"), [
          domain === "project_memory"
            ? "shared-key"
            : domain === "project_artifact"
              ? "shared.md"
              : "shared-slug",
        ]);
      }
    }),
  );

  it.effect("keeps Suite and project memories with the same key and text isolated", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const suiteId = "suite-project-isolation";
      const projectId = "project-suite-isolation";
      yield* sql`
        INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
        VALUES (${suiteId}, 'Isolated', 'isolated-suite', '', 'coord-isolated', ${at}, NULL, 0)
      `;
      yield* seedProject(sql, projectId, false);
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
        VALUES (${suiteId}, 'same-key', 'ship on tuesday', 'fact', 'member', ${at}),
               (${suiteId}, 'suite-only', 'ship on friday', 'fact', 'member', ${at})
      `;
      yield* sql`
        INSERT INTO project_memories (project_id, key, text, kind, origin, updated_at)
        VALUES (${projectId}, 'same-key', 'ship on tuesday', 'fact', 'member', ${at}),
               (${projectId}, 'project-only', 'ship on friday', 'fact', 'member', ${at})
      `;

      const suiteHits = yield* searchSuite({
        suiteId,
        domain: "memory",
        query: "ship friday",
        limit: 5,
      });
      const projectHits = yield* searchProjectMemory({
        projectId,
        query: "ship friday",
        limit: 5,
      });
      const suiteIds = suiteHits.map((hit) => hit.id);
      const projectKeys = projectHits.entries.map((entry) => entry.key);
      assert.include(suiteIds, "suite-only");
      assert.notInclude(suiteIds, "project-only");
      assert.include(projectKeys, "project-only");
      assert.notInclude(projectKeys, "suite-only");

      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(
        (yield* semanticHits(
          { query: "tuesday", domain: "memory", suiteId, limit: 10 },
          fakeEncoder,
        )).map((hit) => hit.id),
        ["same-key"],
      );
      assert.deepStrictEqual(
        (yield* semanticHits(
          { query: "tuesday", domain: "project_memory", suiteId: projectId, limit: 10 },
          fakeEncoder,
        )).map((hit) => hit.id),
        ["same-key"],
      );
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "tuesday", domain: "project_memory", suiteId, limit: 10 },
          fakeEncoder,
        ),
        [],
      );
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "tuesday", domain: "memory", suiteId: projectId, limit: 10 },
          fakeEncoder,
        ),
        [],
      );
    }),
  );

  it.effect(
    "searches project stores lexically and orders projectRecall owner, wiki, then others",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectId = "project-recall";
        yield* seedProject(sql, projectId);
        yield* seedMemory(sql, {
          projectId,
          key: "owner-decision",
          text: "Use tabs for indentation.",
          kind: "preference",
          origin: "owner",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        yield* seedMemory(sql, {
          projectId,
          key: "member-note",
          text: "Tabs indentation is standard here.",
          kind: "fact",
          origin: "member",
          updatedAt: "2026-03-01T00:00:00.000Z",
        });
        yield* seedArtifact(sql, {
          projectId,
          name: "style.md",
          content: "# Style\n\nUse tabs for indentation everywhere.",
          updatedAt: "2026-02-01T00:00:00.000Z",
        });
        yield* seedWikiPage(sql, {
          projectId,
          pageId: "page-style",
          slug: "style-guide",
          title: "Style guide",
          summary: "Tabs for indentation",
          body: "Use tabs for indentation in all files.",
          updatedAt: "2026-02-01T00:00:00.000Z",
        });

        const memory = yield* searchProjectMemory({
          projectId,
          query: "tabs indentation",
          limit: 5,
        });
        assert.deepStrictEqual(
          memory.entries.map((entry) => entry.key),
          ["owner-decision", "member-note"],
        );
        assert.equal(memory.entries[0]?.origin, "owner");

        const artifacts = yield* searchProjectArtifacts({
          projectId,
          query: "tabs indentation",
          limit: 5,
        });
        assert.deepStrictEqual(
          artifacts.artifacts.map((artifact) => artifact.name),
          ["style.md"],
        );
        assert.include(artifacts.artifacts[0]?.matches[0]?.excerpt.toLowerCase() ?? "", "tabs");

        const wiki = yield* searchProjectWiki({
          projectId,
          query: "tabs indentation",
          limit: 5,
        });
        assert.isTrue(wiki.enabled);
        assert.deepStrictEqual(
          wiki.results.map((hit) => hit.slug),
          ["style-guide"],
        );

        yield* sql`UPDATE project_knowledge SET wiki_enabled = 0 WHERE project_id = ${projectId}`;
        const wikiOff = yield* searchProjectWiki({
          projectId,
          query: "tabs indentation",
          limit: 5,
        });
        assert.isFalse(wikiOff.enabled);
        assert.deepStrictEqual(wikiOff.results, []);
        yield* sql`UPDATE project_knowledge SET wiki_enabled = 1 WHERE project_id = ${projectId}`;

        const recalled = yield* projectRecall({ projectId, query: "tabs indentation" });
        assert.equal(recalled.results[0]?.source, "memory");
        assert.equal(recalled.results[0]?.ref, "owner-decision");
        assert.equal(recalled.results[0]?.origin, "owner");
        assert.equal(recalled.results[1]?.source, "wiki");
        assert.equal(recalled.results[1]?.ref, "style-guide");
        const ownerIndex = recalled.results.findIndex(
          (hit) => hit.source === "memory" && hit.ref === "owner-decision",
        );
        const wikiIndex = recalled.results.findIndex((hit) => hit.source === "wiki");
        const memberIndex = recalled.results.findIndex(
          (hit) => hit.source === "memory" && hit.ref === "member-note",
        );
        const artifactIndex = recalled.results.findIndex((hit) => hit.source === "artifact");
        assert.isTrue(ownerIndex >= 0 && wikiIndex > ownerIndex);
        assert.isTrue(memberIndex > wikiIndex);
        assert.isTrue(artifactIndex > wikiIndex);

        const limited = yield* projectRecall({
          projectId,
          query: "tabs indentation",
          limit: 2,
        });
        assert.deepStrictEqual(
          limited.results.map((hit) => hit.ref),
          ["owner-decision", "style-guide"],
        );
        assert.include(limited.note ?? "", "left out");
      }),
  );
});
