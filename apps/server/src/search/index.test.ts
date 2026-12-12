import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { drainIndex, semanticHits, type Encoder } from "./index.ts";

const SYNONYMS = new Map<string, string>([
  ["ship", "release"],
  ["ships", "release"],
  ["releases", "release"],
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

const seedSuite = Effect.fn("SemanticIndexTest.seedSuite")(function* (
  sql: SqlClient.SqlClient,
  suiteId: string,
  wikiEnabled: boolean,
) {
  yield* sql`
    INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
    VALUES (${suiteId}, ${suiteId}, ${`slug-${suiteId}`}, '', ${`coord-${suiteId}`}, ${at}, NULL,
            ${wikiEnabled ? 1 : 0})
  `;
});

const seedMemory = Effect.fn("SemanticIndexTest.seedMemory")(function* (
  sql: SqlClient.SqlClient,
  suiteId: string,
  key: string,
  text: string,
) {
  yield* sql`
    INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
    VALUES (${suiteId}, ${key}, ${text}, 'fact', 'coordinator', ${at})
  `;
});

const seedProject = Effect.fn("SemanticIndexTest.seedProject")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, ${projectId}, '/tmp/project', '[]', ${at}, ${at})
  `;
});

const seedThread = Effect.fn("SemanticIndexTest.seedThread")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly projectId: string;
    readonly title: string;
    readonly payload?: string;
  },
) {
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (
      ${input.threadId}, ${input.projectId}, ${input.title}, 'codex', 'full-access', 'default',
      ${at}, ${at}, ${input.payload ?? "{}"}
    )
  `;
});

const seedMessage = Effect.fn("SemanticIndexTest.seedMessage")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly messageId: string;
    readonly threadId: string;
    readonly text: string;
    readonly role?: string;
    readonly runId?: string;
  },
) {
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      ${input.messageId}, ${input.threadId}, ${input.runId ?? null}, ${input.role ?? "user"}, 0,
      ${at}, ${at}, ${JSON.stringify({ text: input.text })}
    )
  `;
});

const seedCard = Effect.fn("SemanticIndexTest.seedCard")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly suiteId: string;
    readonly id: string;
    readonly seq: number;
    readonly title: string;
    readonly description: string;
    readonly commentId?: string;
    readonly comment?: string;
  },
) {
  yield* sql`
    INSERT INTO suite_kanban_cards (
      id, suite_id, card_key, seq, title, description, status, position, archived_at,
      created_at, updated_at
    ) VALUES (
      ${input.id}, ${input.suiteId}, ${input.id.toUpperCase()}, ${input.seq}, ${input.title},
      ${input.description}, 'todo', 0, NULL, ${at}, ${at}
    )
  `;
  if (input.commentId !== undefined && input.comment !== undefined) {
    yield* sql`
      INSERT INTO suite_kanban_comments (id, suite_id, card_id, body, author_role, created_at)
      VALUES (${input.commentId}, ${input.suiteId}, ${input.id}, ${input.comment}, 'member', ${at})
    `;
  }
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("semantic index", (it) => {
  it.effect("backfills and finds paraphrases in memory, artifact, wiki and kanban", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedSuite(sql, "suite-a", true);
      yield* seedSuite(sql, "suite-b", false);
      yield* seedMemory(sql, "suite-a", "release-cadence", "we ship only on tuesday mornings");
      yield* seedMemory(sql, "suite-b", "release-cadence-b", "we ship only on tuesday mornings");
      yield* sql`
        INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-a', 'parser-notes.md',
                ${"# Parser\n\nwhen the parser drops lines, mend the tokenizer loop"}, 1, ${at}, NULL)
      `;
      yield* sql`
        INSERT INTO wiki_pages
          (page_id, suite_id, slug, title, category, summary, body, revision, state,
           compiled_through, updated_at, updated_by, created_at)
        VALUES ('page-a', 'suite-a', 'release-guide', 'Release guide', 'guide',
                'how releases ship', 'every release ships after the full test suite passes',
                1, 'active', ${at}, ${at}, 'run-1', ${at})
      `;
      yield* seedCard(sql, {
        suiteId: "suite-a",
        id: "card-a1",
        seq: 1,
        title: "Office supplies",
        description: "order spinach and paper towels",
        commentId: "comment-a1",
        comment: "we mend the bicycle chain every spring",
      });

      const processed = yield* drainIndex(fakeEncoder);
      assert.isTrue(processed >= 5, `processed ${processed}`);

      const memory = yield* semanticHits(
        { query: "when do releases happen", domain: "memory", suiteId: "suite-a", limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        memory.map((hit) => hit.id),
        ["release-cadence"],
      );
      const exact = yield* semanticHits(
        { query: "ship only on tuesday", domain: "memory", suiteId: "suite-a", limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        exact.map((hit) => hit.id),
        ["release-cadence"],
      );
      const foreign = yield* semanticHits(
        { query: "when do releases happen", domain: "memory", suiteId: "suite-b", limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        foreign.map((hit) => hit.id),
        ["release-cadence-b"],
      );
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "when do releases happen", domain: "memory", limit: 10 },
          fakeEncoder,
        ),
        [],
      );

      const artifact = yield* semanticHits(
        { query: "fix tokenizer", domain: "artifact", suiteId: "suite-a", limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        artifact.map((hit) => hit.id),
        ["parser-notes.md"],
      );

      const wiki = yield* semanticHits(
        { query: "when do releases happen", domain: "wiki", suiteId: "suite-a", limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        wiki.map((hit) => hit.id),
        ["release-guide"],
      );

      const card = yield* semanticHits(
        { query: "fix bicycle", domain: "kanban", suiteId: "suite-a", limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        card.map((hit) => hit.id),
        ["card-a1"],
      );
      assert.isTrue((card[0]?.score ?? 0) > 0);
      assert.deepStrictEqual(yield* drainIndex(fakeEncoder), 0);
    }),
  );

  it.effect("ranks threads, constrains allow-list before the limit, and reports offsets", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, "project-a");
      yield* seedProject(sql, "project-b");
      yield* seedThread(sql, {
        threadId: "thread-strong",
        projectId: "project-a",
        title: "Quiet work",
      });
      yield* seedMessage(sql, {
        messageId: "msg-strong",
        threadId: "thread-strong",
        text: "release tuesday release tuesday ship ship",
      });
      yield* seedThread(sql, {
        threadId: "thread-weak",
        projectId: "project-a",
        title: "Gardening",
      });
      yield* seedMessage(sql, {
        messageId: "msg-weak",
        threadId: "thread-weak",
        text: "release notes about gardening tools and tuesday walks",
      });
      yield* seedThread(sql, { threadId: "thread-long", projectId: "project-a", title: "Long" });
      yield* seedMessage(sql, {
        messageId: "msg-long",
        threadId: "thread-long",
        text: `${"filler words here ".repeat(90)}we ship the parser on tuesday`,
      });
      yield* drainIndex(fakeEncoder);

      const all = yield* semanticHits(
        { query: "release tuesday", domain: "thread", limit: 10 },
        fakeEncoder,
      );
      assert.deepStrictEqual(all[0]?.id, "thread-strong");
      assert.deepStrictEqual(all[0]?.messageId, "msg-strong");

      const allowed = yield* semanticHits(
        { query: "release tuesday", domain: "thread", limit: 1, allowedThreadIds: ["thread-weak"] },
        fakeEncoder,
      );
      assert.deepStrictEqual(
        allowed.map((hit) => hit.id),
        ["thread-weak"],
      );
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "release tuesday", domain: "thread", limit: 10, allowedThreadIds: [] },
          fakeEncoder,
        ),
        [],
      );
      const otherProject = yield* semanticHits(
        { query: "release tuesday", domain: "thread", limit: 10, projectId: "project-b" },
        fakeEncoder,
      );
      assert.isFalse(otherProject.some((hit) => hit.id === "thread-strong"));

      const long = yield* semanticHits(
        { query: "release parser", domain: "thread", limit: 10, allowedThreadIds: ["thread-long"] },
        fakeEncoder,
      );
      assert.deepStrictEqual(long[0]?.messageId, "msg-long");
      assert.isTrue((long[0]?.offset ?? 0) > 1_000, `offset ${long[0]?.offset}`);
    }),
  );

  it.effect("never exposes rolled-back, subagent or archived content, and tracks edits", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedSuite(sql, "suite-c", true);
      yield* seedMemory(sql, "suite-c", "day", "ship on tuesday");
      yield* sql`
        INSERT INTO wiki_pages
          (page_id, suite_id, slug, title, category, summary, body, revision, state,
           compiled_through, updated_at, updated_by, created_at)
        VALUES ('page-c', 'suite-c', 'topic', 'Topic', 'guide', 'summary',
                'we ship on tuesday', 1, 'active', ${at}, ${at}, 'run-1', ${at})
      `;
      yield* seedCard(sql, {
        suiteId: "suite-c",
        id: "card-c1",
        seq: 1,
        title: "Fence painting",
        description: "paint the fence",
        commentId: "comment-c1",
        comment: "photograph the harbor at dawn",
      });
      yield* seedThread(sql, { threadId: "thread-c", projectId: "project-a", title: "Weekly" });
      yield* seedMessage(sql, {
        messageId: "msg-c",
        threadId: "thread-c",
        text: "ship on tuesday",
      });
      yield* seedThread(sql, {
        threadId: "thread-sub",
        projectId: "project-a",
        title: "Hidden",
        payload: JSON.stringify({ lineage: { relationshipToParent: "subagent" } }),
      });
      yield* seedMessage(sql, {
        messageId: "msg-sub",
        threadId: "thread-sub",
        text: "ship on tuesday",
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-rb', 'thread-c', 1, 'codex', 'rolled_back', ${at}, '{}')
      `;
      yield* seedThread(sql, { threadId: "thread-rb", projectId: "project-a", title: "Rolled" });
      yield* seedMessage(sql, {
        messageId: "msg-rb",
        threadId: "thread-rb",
        text: "ship the rollback secret plan",
        runId: "run-rb",
      });
      yield* drainIndex(fakeEncoder);

      const wikiQuery = {
        query: "release tuesday",
        domain: "wiki" as const,
        suiteId: "suite-c",
        limit: 10,
      };
      assert.lengthOf(yield* semanticHits(wikiQuery, fakeEncoder), 1);
      yield* sql`UPDATE suites SET wiki_enabled = 0 WHERE suite_id = 'suite-c'`;
      assert.deepStrictEqual(yield* semanticHits(wikiQuery, fakeEncoder), []);
      yield* sql`UPDATE suites SET wiki_enabled = 1 WHERE suite_id = 'suite-c'`;
      yield* drainIndex(fakeEncoder);
      assert.lengthOf(yield* semanticHits(wikiQuery, fakeEncoder), 1);

      const dayQuery = {
        query: "release tuesday",
        domain: "memory" as const,
        suiteId: "suite-c",
        limit: 10,
      };
      assert.deepStrictEqual(
        (yield* semanticHits(dayQuery, fakeEncoder)).map((hit) => hit.id),
        ["day"],
      );
      yield* sql`UPDATE suite_memories SET text = 'mend the bicycle' WHERE suite_id = 'suite-c' AND key = 'day'`;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* semanticHits(dayQuery, fakeEncoder), []);
      assert.deepStrictEqual(
        (yield* semanticHits(
          { query: "fix bicycle", domain: "memory", suiteId: "suite-c", limit: 10 },
          fakeEncoder,
        )).map((hit) => hit.id),
        ["day"],
      );
      yield* sql`DELETE FROM suite_memories WHERE suite_id = 'suite-c' AND key = 'day'`;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "fix bicycle", domain: "memory", suiteId: "suite-c", limit: 10 },
          fakeEncoder,
        ),
        [],
      );

      const cardQuery = {
        query: "picture harbor",
        domain: "kanban" as const,
        suiteId: "suite-c",
        limit: 10,
      };
      assert.deepStrictEqual(
        (yield* semanticHits(cardQuery, fakeEncoder)).map((hit) => hit.id),
        ["card-c1"],
      );
      yield* sql`UPDATE suite_kanban_cards SET archived_at = ${at} WHERE id = 'card-c1'`;
      assert.deepStrictEqual(yield* semanticHits(cardQuery, fakeEncoder), []);
      yield* sql`UPDATE suite_kanban_cards SET archived_at = NULL WHERE id = 'card-c1'`;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(
        (yield* semanticHits(cardQuery, fakeEncoder)).map((hit) => hit.id),
        ["card-c1"],
      );
      yield* sql`DELETE FROM suite_kanban_comments WHERE id = 'comment-c1'`;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* semanticHits(cardQuery, fakeEncoder), []);

      const threadHits = yield* semanticHits(
        { query: "release secret", domain: "thread", limit: 10 },
        fakeEncoder,
      );
      assert.isFalse(threadHits.some((hit) => hit.id === "thread-rb"));
      const subHits = yield* semanticHits(
        { query: "release tuesday", domain: "thread", limit: 10, allowedThreadIds: ["thread-sub"] },
        fakeEncoder,
      );
      assert.deepStrictEqual(subHits, []);

      const weeklyQuery = {
        query: "release tuesday",
        domain: "thread" as const,
        limit: 10,
        allowedThreadIds: ["thread-c"],
      };
      assert.lengthOf(yield* semanticHits(weeklyQuery, fakeEncoder), 1);
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = 'thread-c'`;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(yield* semanticHits(weeklyQuery, fakeEncoder), []);
    }),
  );

  it.effect("skips malformed vectors, honors model version, and resumes after a restart", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE semantic_passages SET vector = X'FF01' WHERE domain = 'memory' AND suite_id = 'suite-a'`;
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "when do releases happen", domain: "memory", suiteId: "suite-a", limit: 10 },
          fakeEncoder,
        ),
        [],
      );
      yield* sql`UPDATE semantic_passages SET vector = NULL WHERE domain = 'artifact' AND suite_id = 'suite-a'`;
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "fix tokenizer", domain: "artifact", suiteId: "suite-a", limit: 10 },
          fakeEncoder,
        ),
        [],
      );
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "when do releases happen", domain: "memory", suiteId: "suite-a", limit: 10 },
          null,
        ),
        [],
      );
      assert.deepStrictEqual(yield* drainIndex(null), 0);

      yield* sql`UPDATE semantic_passages SET model_id = 'stale-v0' WHERE domain = 'wiki'`;
      yield* sql`UPDATE semantic_meta SET value = 'stale-v0' WHERE key = 'model_id'`;
      assert.deepStrictEqual(
        yield* semanticHits(
          { query: "when do releases happen", domain: "wiki", suiteId: "suite-a", limit: 10 },
          fakeEncoder,
        ),
        [],
      );
      assert.isTrue((yield* drainIndex(fakeEncoder)) > 0);
      assert.deepStrictEqual(
        (yield* semanticHits(
          { query: "when do releases happen", domain: "wiki", suiteId: "suite-a", limit: 10 },
          fakeEncoder,
        )).map((hit) => hit.id),
        ["release-guide"],
      );

      // A restart is stateless: the persisted cursor plus pending queue are the whole state.
      yield* sql`DELETE FROM semantic_passages WHERE domain = 'memory' AND suite_id = 'suite-a'`;
      yield* sql`DELETE FROM semantic_pending WHERE domain = 'memory'`;
      yield* sql`
        UPDATE semantic_cursors SET cursor_suite_id = '', cursor_item_id = '', complete = 0
        WHERE domain = 'memory'
      `;
      yield* drainIndex(fakeEncoder);
      assert.deepStrictEqual(
        (yield* semanticHits(
          { query: "when do releases happen", domain: "memory", suiteId: "suite-a", limit: 10 },
          fakeEncoder,
        )).map((hit) => hit.id),
        ["release-cadence"],
      );
    }),
  );

  it.effect(
    "falls back with no index yet and never ranks stale edits or renames before drain",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memIds = (query: string) =>
          semanticHits(
            { query, domain: "memory", suiteId: "suite-d", limit: 10 },
            fakeEncoder,
          ).pipe(Effect.map((hits) => hits.map((hit) => hit.id)));
        const thrIds = (query: string) =>
          semanticHits(
            { query, domain: "thread", limit: 10, allowedThreadIds: ["thread-stale-d"] },
            fakeEncoder,
          ).pipe(Effect.map((hits) => hits.map((hit) => hit.messageId)));
        yield* seedSuite(sql, "suite-d", true);
        yield* seedMemory(sql, "suite-d", "day-d", "ship on tuesday");
        // Missing index: no passages yet, so semantic search answers nothing.
        assert.deepStrictEqual(yield* memIds("release tuesday"), []);
        yield* drainIndex(fakeEncoder);
        assert.deepStrictEqual(yield* memIds("release tuesday"), ["day-d"]);
        // Edit before drain: pending is dirty, so neither old nor new text ranks.
        yield* sql`UPDATE suite_memories SET text = 'mend the bicycle' WHERE suite_id = 'suite-d' AND key = 'day-d'`;
        assert.deepStrictEqual(yield* memIds("release tuesday"), []);
        assert.deepStrictEqual(yield* memIds("fix bicycle"), []);
        yield* drainIndex(fakeEncoder);
        assert.deepStrictEqual(yield* memIds("release tuesday"), []);
        assert.deepStrictEqual(yield* memIds("fix bicycle"), ["day-d"]);
        // Rename before drain: the old key must not rank under stale passages either.
        yield* sql`UPDATE suite_memories SET key = 'day-renamed' WHERE suite_id = 'suite-d' AND key = 'day-d'`;
        assert.deepStrictEqual(yield* memIds("fix bicycle"), []);
        yield* drainIndex(fakeEncoder);
        assert.deepStrictEqual(yield* memIds("fix bicycle"), ["day-renamed"]);
        // Deleted derived data reads as no hits, never as an error.
        yield* sql`DELETE FROM semantic_passages WHERE domain = 'memory' AND suite_id = 'suite-d'`;
        assert.deepStrictEqual(yield* memIds("fix bicycle"), []);
        yield* seedThread(sql, {
          threadId: "thread-stale-d",
          projectId: "project-a",
          title: "Plain",
        });
        yield* seedMessage(sql, {
          messageId: "msg-stale-d",
          threadId: "thread-stale-d",
          text: "ship on tuesday",
        });
        yield* drainIndex(fakeEncoder);
        assert.deepStrictEqual(yield* thrIds("release tuesday"), ["msg-stale-d"]);
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify({ text: "mend the bicycle" })} WHERE message_id = 'msg-stale-d'`;
        assert.deepStrictEqual(yield* thrIds("release tuesday"), []);
        assert.deepStrictEqual(yield* thrIds("fix bicycle"), []);
        yield* drainIndex(fakeEncoder);
        assert.deepStrictEqual(yield* thrIds("release tuesday"), []);
        assert.deepStrictEqual(yield* thrIds("fix bicycle"), ["msg-stale-d"]);
      }),
  );
});
