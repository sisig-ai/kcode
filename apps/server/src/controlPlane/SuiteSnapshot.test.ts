import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestrationV2AppThreadJson,
  ProjectId,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SuiteSnapshot from "./SuiteSnapshot.ts";

const suiteId = SuiteId.make("suite-ship");
const otherSuiteId = SuiteId.make("suite-unrelated");
const coordinatorThreadId = ThreadId.make("thread:suite-chat");
const otherCoordinatorThreadId = ThreadId.make("thread:other-chat");
const memberThreadId = ThreadId.make("thread:member");
const providerInstanceId = ProviderInstanceId.make("codex");
const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;

const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(layerDatabase),
);
const layerStores = Layer.mergeAll(
  layerDatabase,
  EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  layerProjectionStore,
);
const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
const layerSnapshot = SuiteSnapshot.layer.pipe(
  Layer.provide(Layer.mergeAll(layerEventSink, layerStores, NodeCrypto.layerDigest)),
);
const layerTest = Layer.mergeAll(layerEventSink, layerStores, layerSnapshot);

const makeDatabase = () => Layer.build(layerTest);

const encodeThread = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));

const coordinatorThread = (
  createdAt: DateTime.Utc,
  updatedAt: DateTime.Utc,
): OrchestrationV2AppThread => ({
  id: coordinatorThreadId,
  projectId: ProjectId.make("suites"),
  title: "Ship the thing",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    rootThreadId: coordinatorThreadId,
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  createdAt,
  updatedAt,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
  pinOrderKey: null,
  activeOrderKey: null,
  lastVisitedAt: null,
});

const seed = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO suites (
        suite_id, title, goal, coordinator_thread_id, created_at, archived_at, color, instructions,
        autonomy_enabled, autonomy_paused, autonomy_daily_limit, quiet_hours_json,
        background_model_selection_json, authority_preset, notify_approvals, notify_failures, icon,
        slug, kanban_prefix, kanban_next_seq, kanban_revision
      ) VALUES (
        ${suiteId}, 'Ship the thing', 'Ship it every week', ${coordinatorThreadId}, ${at(1)}, NULL,
        'teal', 'Be brief. Ship on Fridays.',
        1, 1, 7, '{"start":"22:00","end":"06:00"}',
        '{"instanceId":"codex","model":"gpt-5.4-mini"}', 'broad', 0, 1, 'rocket',
        'ship-the-thing', 'SHIP', 3, 7
      )
    `;
    yield* sql`
      INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at, slug)
      VALUES (${otherSuiteId}, 'Unrelated', '', ${otherCoordinatorThreadId}, ${at(1)}, NULL, 'unrelated')
    `;
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
      VALUES (${suiteId}, 'environment-a', ${memberThreadId}, 'Fix the parser', 'launched', ${at(2)})
    `;
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
      VALUES (${suiteId}, 'environment-a', 'thread:member-2', 'Write the docs', 'added', ${at(3)})
    `;
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
      VALUES (${otherSuiteId}, 'environment-a', 'thread:other-member', 'Other work', 'launched', ${at(3)})
    `;
    yield* sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id, origin)
      VALUES (${suiteId}, 'release-day', 'Fridays only', 'preference', ${at(2)}, ${memberThreadId}, 'owner')
    `;
    yield* sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id, origin)
      VALUES (${suiteId}, 'plan', 'Land the parser first', 'fact', ${at(3)}, ${coordinatorThreadId}, 'coordinator')
    `;
    yield* sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id, origin)
      VALUES (${suiteId}, 'release-day-proposal', 'Thursdays instead', 'preference', ${at(4)}, ${memberThreadId}, 'member')
    `;
    yield* sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id, origin)
      VALUES (${otherSuiteId}, 'plan', 'Not this Suite', 'fact', ${at(3)}, ${otherCoordinatorThreadId}, 'coordinator')
    `;
    yield* sql`
      INSERT INTO suite_memory_history (
        history_id, suite_id, key, text, kind, origin, updated_at, updated_by_thread_id, replaced_at
      ) VALUES (
        1, ${suiteId}, 'plan', 'Land the parser last', 'fact', 'coordinator', ${at(2)},
        ${coordinatorThreadId}, ${at(3)}
      )
    `;
    yield* sql`
      INSERT INTO suite_memory_history (
        history_id, suite_id, key, text, kind, origin, updated_at, updated_by_thread_id, replaced_at
      ) VALUES (
        2, ${suiteId}, 'plan', 'Land the parser soon', 'fact', 'coordinator', ${at(3)},
        ${coordinatorThreadId}, ${at(4)}
      )
    `;
    yield* sql`
      INSERT INTO suite_memory_tombstones (suite_id, key, forgotten_at)
      VALUES (${suiteId}, 'stale-decision', ${at(4)})
    `;
    yield* sql`
      INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
      VALUES (${suiteId}, 'plan.md', '# Plan', 3, ${at(2)}, ${coordinatorThreadId})
    `;
    yield* sql`
      INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
      VALUES (${suiteId}, 'notes.md', '# Notes', 3, ${at(3)}, ${memberThreadId})
    `;
    yield* sql`
      INSERT INTO suite_commitments (
        commitment_id, suite_id, outcome, done_when, owner, thread_environment_id, thread_id, run_id,
        state, due_at, retry_at, resolution, evidence, relies_on, flag, source, source_ref,
        created_at, updated_at, closed_at
      ) VALUES (
        'commitment-1', ${suiteId}, 'Parser lands', 'Tests pass', 'agent', 'environment-a',
        ${memberThreadId}, 'run:member-1', 'in_progress', ${at(5)}, NULL, NULL, NULL,
        '["release-day"]', NULL, 'coordinator', NULL, ${at(2)}, ${at(3)}, NULL
      )
    `;
    yield* sql`
      INSERT INTO suite_commitments (
        commitment_id, suite_id, outcome, done_when, owner, thread_environment_id, thread_id, run_id,
        state, due_at, retry_at, resolution, evidence, relies_on, flag, source, source_ref,
        created_at, updated_at, closed_at
      ) VALUES (
        'commitment-2', ${suiteId}, 'Docs land', 'Reviewed', 'agent', 'environment-a',
        'thread:member-2', NULL, 'done', NULL, NULL, 'Merged in #12', 'Two approvals', '[]',
        NULL, 'coordinator', NULL, ${at(2)}, ${at(4)}, ${at(4)}
      )
    `;
    yield* sql`
      INSERT INTO suite_wake_conditions (
        suite_id, condition_key, kind, label, first_seen_at, last_seen_at, woken_at, resolved_at
      ) VALUES (
        ${suiteId}, 'run-failed:member-1', 'run_failed', 'Member run failed', ${at(3)}, ${at(4)},
        ${at(4)}, NULL
      )
    `;
    yield* sql`
      INSERT INTO suite_background_turns (
        turn_id, suite_id, message_id, reasons_json, catch_up, dispatched_at, outcome, summary,
        checked_json, recorded_at, dismissed_at, restore_model_selection_json
      ) VALUES (
        'turn-1', ${suiteId}, 'message:turn-1', '["wake"]', 1, ${at(4)}, 'reported', 'Nothing yet',
        '[]', ${at(4)}, NULL, '{"instanceId":"codex","model":"gpt-5.4"}'
      )
    `;
    yield* sql`
      INSERT INTO suite_needs_you (
        suite_id, item_id, kind, title, detail, thread_environment_id, thread_id, commitment_id,
        activity_id, since, notified_at
      ) VALUES (
        ${suiteId}, 'needs-1', 'needs_user', 'Approve the release', 'Waiting on you',
        'environment-a', ${memberThreadId}, 'commitment-1', NULL, ${at(4)}, ${at(4)}
      )
    `;
    yield* sql`
      INSERT INTO suite_needs_you (
        suite_id, item_id, kind, title, detail, thread_environment_id, thread_id, commitment_id,
        activity_id, since, notified_at
      ) VALUES (
        ${otherSuiteId}, 'needs-other', 'needs_user', 'Other item', NULL, 'environment-a',
        'thread:other-member', NULL, NULL, ${at(4)}, NULL
      )
    `;
    yield* sql`
      INSERT INTO wiki_pages (
        page_id, suite_id, slug, title, category, summary, body, revision, state,
        compiled_through, updated_at, updated_by, created_at
      ) VALUES (
        'page-1', ${suiteId}, 'release-policy', 'Release policy', 'Preference', 'Fridays only',
        '# Release policy', 3, 'published', ${at(4)}, ${at(4)}, 'run-1', ${at(2)}
      )
    `;
    yield* sql`
      INSERT INTO wiki_claims (
        claim_id, suite_id, run_id, source_kind, source_ref, source_version, source_origin,
        source_at, unit, unit_hash, quote, text, target_slug, target_title, target_category, state,
        page_id, marker, drop_reason, quote_state, created_at
      ) VALUES (
        'claim-1', ${suiteId}, 'run-1', 'memory', 'release-day', 'memory:1', 'owner', ${at(2)},
        NULL, 'hash-1', 'Fridays only', 'Never merge on Fridays.', 'release-policy',
        'Release policy', 'Preference', 'page', 'page-1', '^c1', NULL, 'valid', ${at(3)}
      )
    `;
    yield* sql`
      INSERT INTO suite_kanban_cards (
        id, suite_id, card_key, seq, title, description, status, position, archived_at,
        created_by_thread_id, updated_by_thread_id, created_at, updated_at
      ) VALUES (
        'card-1', ${suiteId}, 'SHIP-001', 1, 'Land the parser', 'Parser first', 'todo', 0, NULL,
        ${coordinatorThreadId}, ${coordinatorThreadId}, ${at(2)}, ${at(3)}
      )
    `;
    yield* sql`
      INSERT INTO suite_kanban_cards (
        id, suite_id, card_key, seq, title, description, status, position, archived_at,
        created_by_thread_id, updated_by_thread_id, created_at, updated_at
      ) VALUES (
        'card-2', ${suiteId}, 'SHIP-002', 2, 'Write the docs', '', 'in_progress', 0, NULL,
        ${memberThreadId}, ${memberThreadId}, ${at(3)}, ${at(4)}
      )
    `;
    yield* sql`
      INSERT INTO suite_kanban_comments (
        id, suite_id, card_id, body, author_role, author_thread_id, created_at
      ) VALUES (
        'comment-1', ${suiteId}, 'card-1', 'Starting now', 'coordinator', ${coordinatorThreadId},
        ${at(3)}
      )
    `;
    yield* sql`
      INSERT INTO suite_kanban_comments (
        id, suite_id, card_id, body, author_role, author_thread_id, created_at
      ) VALUES (
        'comment-2', ${suiteId}, 'card-1', 'Notes attached', 'member', ${memberThreadId}, ${at(4)}
      )
    `;
    yield* sql`
      INSERT INTO suite_kanban_card_artifacts (
        suite_id, card_id, artifact_name, created_at, created_by_thread_id
      ) VALUES (${suiteId}, 'card-1', 'plan.md', ${at(3)}, ${coordinatorThreadId})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
        interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at,
        deleted_at, payload_json
      ) VALUES (
        ${coordinatorThreadId}, 'suites', 'Ship the thing', 'codex', 'codex', 'full-access',
        'default', NULL, ${at(1)}, ${at(4)}, NULL, NULL,
      ${encodeThread(coordinatorThread(DateTime.makeUnsafe(at(1)), DateTime.makeUnsafe(at(4))))}
      )
    `;
    for (const [runId, ordinal] of [
      ["run-1", 0],
      ["run-2", 1],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
          completed_at, payload_json
        ) VALUES (
          ${runId}, ${coordinatorThreadId}, ${ordinal}, 'codex', NULL, 'completed', ${at(1)},
          ${at(2)}, '{}'
        )
      `;
    }
    for (const [index, role] of ["user", "assistant", "user", "assistant"].entries()) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
          payload_json
        ) VALUES (
          ${`message-${index + 1}`}, ${coordinatorThreadId}, ${index < 2 ? "run-1" : "run-2"},
          NULL, ${role}, 0, ${at(index + 1)}, ${at(index + 1)}, '{}'
        )
      `;
    }
    for (const [index, turnItemId] of ["item-1", "item-2"].entries()) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${turnItemId}, ${coordinatorThreadId}, ${index === 0 ? "run-1" : "run-2"}, NULL, NULL,
          NULL, NULL, ${index * 1000}, ${index === 0 ? "user_message" : "assistant_message"},
          'completed', ${at(index + 1)}, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
        VALUES (${coordinatorThreadId}, ${turnItemId}, ${index})
      `;
    }
    yield* sql`
      INSERT INTO orchestration_v2_projection_plans (
        plan_id, thread_id, run_id, node_id, kind, status, payload_json
      ) VALUES (
        'plan-1', ${coordinatorThreadId}, 'run-1', 'node-1', 'todo', 'active', '{}'
      )
    `;
    // Machine-local: provider sessions never leave the environment that ran the turns.
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
        first_run_ordinal, last_run_ordinal, updated_at, payload_json
      ) VALUES (
        'provider-thread-1', ${coordinatorThreadId}, NULL, 'codex', NULL, 'idle', 0, 1, ${at(2)}, '{}'
      )
    `;
    const taskRow = (taskId: string, threadId: string) => sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
        creation_source, created_at, updated_at, next_run_at, last_run_at, last_run_status,
        last_run_error, run_count, thread_mode
      ) VALUES (
        ${taskId}, 'Weekly review', 'Review the Suite', 1, '{"kind":"daily","hour":9}', 'suites',
        ${threadId}, '{"type":"reuse"}', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access',
        'default', 'user', 'web', ${at(1)}, ${at(2)}, ${at(5)}, NULL, 'never', NULL, 0, 'continue'
      )
    `;
    yield* taskRow("task-1", coordinatorThreadId);
    yield* taskRow("task-unrelated", "thread:member-2");
  });

const rowsOf = (sql: SqlClient.SqlClient, table: string) =>
  sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);

const sortKeys = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, item]) => [key, sortKeys(item)]),
  );
};

// A projection row's payload is JSON, so its key order is not part of the state it records.
const canonicalValue = (column: string, value: unknown) => {
  if (column !== "payload_json" || typeof value !== "string") return value;
  try {
    return JSON.stringify(sortKeys(JSON.parse(value)));
  } catch {
    return value;
  }
};

const canonicalRow = (row: Record<string, unknown>) =>
  JSON.stringify(
    Object.entries(row)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([column, value]) => [column, canonicalValue(column, value)]),
  );

const dump = (sql: SqlClient.SqlClient, tables: ReadonlyArray<string>) =>
  Effect.forEach(
    tables,
    (table) =>
      rowsOf(sql, table).pipe(
        Effect.map((rows) => [table, rows.map(canonicalRow).toSorted()] as const),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((entries) => Object.fromEntries(entries)));

const handoff: OrchestrationV2ThreadHandoff = {
  state: "departed",
  handoffId: "h1",
  environmentId: EnvironmentId.make("environment-a"),
  label: "A",
  threadId: coordinatorThreadId,
};

const threadPayloadOf = (sql: SqlClient.SqlClient) =>
  sql<{ payload_json: string }>`
    SELECT payload_json FROM orchestration_v2_projection_threads
    WHERE thread_id = ${coordinatorThreadId}
  `.pipe(
    Effect.map((rows) => {
      const stored = rows[0]?.payload_json;
      assert.ok(stored !== undefined);
      return JSON.parse(stored) as Record<string, unknown>;
    }),
  );

// Every id survives the move: the Suite's rows and its coordinator chat's history land on the
// target unchanged, the chat learns where it came from, and nothing machine-local travels.
it.effect("moves one Suite, its chat and its bound tasks, then replaces them idempotently", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const source = yield* makeDatabase();
      const target = yield* makeDatabase();
      const sourceSql = Context.get(source, SqlClient.SqlClient);
      const targetSql = Context.get(target, SqlClient.SqlClient);
      const snapshots = Context.get(target, SuiteSnapshot.SuiteSnapshot);

      yield* seed(sourceSql);

      const payload = yield* Context.get(source, SuiteSnapshot.SuiteSnapshot).exportSuite(suiteId);
      assert.match(payload.digest, /^[0-9a-f]{64}$/);
      assert.deepStrictEqual(
        Object.keys(payload.tables).toSorted(),
        [
          "coordinator_rollovers",
          "memory_archive",
          "memory_consolidation_runs",
          "memory_proposals",
          "orchestration_v2_projection_messages",
          "orchestration_v2_projection_plans",
          "orchestration_v2_projection_runs",
          "orchestration_v2_projection_threads",
          "orchestration_v2_projection_turn_items",
          "orchestration_v2_turn_item_positions",
          "scheduled_tasks",
          "suite_artifacts",
          "suite_background_turns",
          "suite_commitments",
          "suite_kanban_card_artifacts",
          "suite_kanban_cards",
          "suite_kanban_comments",
          "suite_memories",
          "suite_memory_history",
          "suite_memory_tombstones",
          "suite_needs_you",
          "suite_threads",
          "suite_wake_conditions",
          "suites",
          "wiki_claims",
          "wiki_page_revisions",
          "wiki_pages",
          "wiki_runs",
          "wiki_source_state",
        ],
        "no provider or mirror table travels",
      );
      assert.deepStrictEqual(
        payload.tables["scheduled_tasks"]?.map((row) => row["task_id"]),
        ["task-1"],
        "only the tasks bound to the coordinator chat travel",
      );

      yield* snapshots.importSuite(payload, { chatHandoff: handoff });

      const sourceThreadRow = payload.tables["orchestration_v2_projection_threads"]?.[0];
      const sourceThreadPayload = JSON.parse(String(sourceThreadRow?.["payload_json"])) as Record<
        string,
        unknown
      >;

      for (const [table, expected] of Object.entries(payload.tables)) {
        const actual = yield* rowsOf(targetSql, table);
        if (table === "orchestration_v2_projection_threads") {
          const rest = (rows: ReadonlyArray<Record<string, unknown>>) =>
            rows.map(({ payload_json: _payloadJson, ...row }) => canonicalRow(row)).toSorted();
          assert.deepStrictEqual(rest(actual), rest(expected), table);
          continue;
        }
        assert.deepStrictEqual(
          actual.map(canonicalRow).toSorted(),
          expected.map(canonicalRow).toSorted(),
          table,
        );
      }
      assert.deepStrictEqual(
        (yield* rowsOf(targetSql, "wiki_pages")).map((row) => [row["page_id"], row["revision"]]),
        [["page-1", 3]],
        "a compiled wiki page travels with its revision",
      );
      assert.deepStrictEqual(
        (yield* rowsOf(targetSql, "wiki_claims")).map((row) => [row["claim_id"], row["quote"]]),
        [["claim-1", "Fridays only"]],
        "a wiki claim travels with its verbatim quote",
      );
      assert.deepStrictEqual(
        (yield* targetSql`
          SELECT kanban_prefix AS "kanban_prefix", kanban_next_seq AS "kanban_next_seq",
                 kanban_revision AS "kanban_revision"
          FROM suites WHERE suite_id = ${suiteId}
        `).map((row) => [row["kanban_prefix"], row["kanban_next_seq"], row["kanban_revision"]]),
        [["SHIP", 3, 7]],
        "the kanban prefix, counter and revision travel",
      );
      for (const table of [
        "suite_kanban_cards",
        "suite_kanban_comments",
        "suite_kanban_card_artifacts",
      ]) {
        assert.deepStrictEqual(
          (yield* rowsOf(targetSql, table)).map(canonicalRow).toSorted(),
          (payload.tables[table] ?? []).map(canonicalRow).toSorted(),
          table,
        );
      }
      assert.deepStrictEqual(yield* threadPayloadOf(targetSql), {
        ...sourceThreadPayload,
        handoff,
      });
      assert.deepStrictEqual(
        (yield* rowsOf(targetSql, "orchestration_v2_projection_provider_threads")).length,
        0,
        "provider sessions stay on the machine that ran them",
      );
      assert.deepStrictEqual(
        (yield* rowsOf(targetSql, "suites")).map((row) => row["suite_id"]),
        [suiteId],
        "the unrelated Suite stays behind",
      );
      const announcements = yield* targetSql<{ event_type: string; stream_id: string }>`
        SELECT event_type, stream_id FROM orchestration_events
      `;
      assert.deepStrictEqual(announcements, [
        { event_type: "thread.metadata-updated", stream_id: coordinatorThreadId },
      ]);
      // The announce event is what makes the read model and live clients see the imported chat.
      const served = yield* Context.get(target, ProjectionStore.ProjectionStoreV2).getThreadRecords(
        coordinatorThreadId,
        [],
      );
      assert.strictEqual(served.thread.title, "Ship the thing");
      assert.deepStrictEqual(served.thread.handoff, handoff);

      const tables = Object.keys(payload.tables).toSorted();
      const imported = yield* dump(targetSql, tables);

      const tampered = JSON.parse(JSON.stringify(payload)) as SuiteSnapshot.SuiteSnapshotPayload;
      (tampered.tables["suite_memories"]![0] as Record<string, unknown>)["text"] = "Something else";
      const failure = yield* Effect.flip(snapshots.importSuite(tampered, { chatHandoff: handoff }));
      assert.strictEqual(failure._tag, "SuiteSnapshotDigestMismatchError");
      assert.deepStrictEqual(yield* dump(targetSql, tables), imported, "nothing was written");

      const redirected = JSON.parse(JSON.stringify(payload)) as SuiteSnapshot.SuiteSnapshotPayload;
      (redirected as { coordinatorThreadId: string }).coordinatorThreadId = "thread:other-chat";
      const misplaced = yield* Effect.flip(
        snapshots.importSuite(redirected, { chatHandoff: handoff }),
      );
      assert.strictEqual(misplaced._tag, "SuiteSnapshotSuiteMismatchError");
      assert.deepStrictEqual(yield* dump(targetSql, tables), imported, "another chat is untouched");

      yield* snapshots.importSuite(payload, { chatHandoff: handoff });
      assert.deepStrictEqual(
        yield* dump(targetSql, tables),
        imported,
        "a re-import changes nothing",
      );
      assert.strictEqual(
        (yield* targetSql`SELECT 1 FROM orchestration_events`).length,
        1,
        "a re-import announces nothing new",
      );

      yield* snapshots.importSuite(payload, { chatHandoff: null });
      assert.deepStrictEqual(
        "handoff" in (yield* threadPayloadOf(targetSql)),
        false,
        "a local import clears the move",
      );
    }),
  ),
);

it.effect("repairs the kanban prefix of a snapshot from an older server on import", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const source = yield* makeDatabase();
      const target = yield* makeDatabase();
      const sourceSql = Context.get(source, SqlClient.SqlClient);
      const targetSql = Context.get(target, SqlClient.SqlClient);
      const snapshots = Context.get(target, SuiteSnapshot.SuiteSnapshot);

      yield* seed(sourceSql);
      const payload = yield* Context.get(source, SuiteSnapshot.SuiteSnapshot).exportSuite(suiteId);
      const legacy = JSON.parse(JSON.stringify(payload)) as SuiteSnapshot.SuiteSnapshotPayload;
      const suiteRow = legacy.tables["suites"]!.find((row) => row["suite_id"] === suiteId)!;
      const mutableRow = suiteRow as Record<string, unknown>;
      delete mutableRow["kanban_prefix"];
      delete mutableRow["kanban_next_seq"];
      delete mutableRow["kanban_revision"];
      const digests = yield* Digest.Digest;
      (legacy as { digest: string }).digest = yield* digests
        .digestHex(Digest.sha256, new TextEncoder().encode(JSON.stringify(sortKeys(legacy.tables))))
        .pipe(Effect.orDie);

      yield* snapshots.importSuite(legacy, { chatHandoff: null });

      const rows = yield* targetSql`
        SELECT kanban_prefix AS "kanban_prefix" FROM suites WHERE suite_id = ${suiteId}
      `;
      assert.equal(rows[0]?.["kanban_prefix"], "STT");
    }).pipe(Effect.provide(NodeCrypto.layerDigest)),
  ),
);
