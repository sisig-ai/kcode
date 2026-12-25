import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import ProviderTranscripts from "../persistence/Migrations/189_ProviderTranscripts.ts";
import * as ProviderTranscriptStore from "./ProviderTranscriptStore.ts";

const key = {
  providerInstanceId: "openai-compatible",
  nativeThreadId: "native-1",
  threadId: "thread-1",
} as const;

const memoryLayer = NodeSqliteClient.layer({ filename: ":memory:" });

const inMemory = <A, E>(
  use: (
    sql: SqlClient.SqlClient,
    store: ReturnType<typeof ProviderTranscriptStore.make>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ProviderTranscripts;
    return yield* use(sql, ProviderTranscriptStore.make(sql));
  }).pipe(Effect.provide(memoryLayer));

const withDatabase = <A, E>(
  filename: string,
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
      const sql = Context.get(context, SqlClient.SqlClient);
      yield* ProviderTranscripts.pipe(Effect.provideService(SqlClient.SqlClient, sql));
      return yield* use(sql);
    }),
  );

describe("ProviderTranscriptStore", () => {
  it.effect("round trips rows in sequence order and keeps instances apart", () =>
    inMemory((sql, store) =>
      Effect.gen(function* () {
        assert.isNull(yield* store.load(key));
        yield* store.create(key);
        assert.deepStrictEqual(yield* store.load(key), []);
        yield* store.create(key);
        assert.deepStrictEqual(yield* store.load(key), []);

        const rows = [
          { nativeTurnId: "turn-1", payload: { role: "user", text: "hello" } },
          { nativeTurnId: "turn-1", payload: { role: "assistant", text: "hi" } },
          { nativeTurnId: "turn-2", payload: { role: "user", text: "again" } },
        ];
        yield* store.append({ ...key, threadId: "thread:caller-mismatch" }, rows);
        assert.deepStrictEqual(yield* store.load(key), rows);
        const entries = yield* sql<{ readonly sequence: number; readonly thread_id: string }>`
          SELECT sequence, thread_id FROM provider_transcript_entries
          WHERE provider_instance_id = 'openai-compatible' AND native_thread_id = 'native-1'
          ORDER BY sequence
        `;
        assert.deepStrictEqual(
          entries.map((row) => row.sequence),
          [1, 2, 3],
        );
        assert.deepStrictEqual(
          entries.map((row) => row.thread_id),
          ["thread-1", "thread-1", "thread-1"],
        );

        const otherInstance = { ...key, providerInstanceId: "anthropic-compatible" };
        yield* store.create(otherInstance);
        const otherRows = [{ nativeTurnId: "turn-1", payload: { role: "user", text: "other" } }];
        yield* store.append(otherInstance, otherRows);
        assert.deepStrictEqual(yield* store.load(key), rows);
        assert.deepStrictEqual(yield* store.load(otherInstance), otherRows);

        const providerKey = "sk-test-provider-0000000000000000";
        const wrappedKey = "sk-test-wrapped-1111111111111111";
        const editArguments = JSON.stringify({
          path: "notes.txt",
          old_string: 'apiKey: "x..."',
          new_string: 'apiKey: "x..."',
        });
        const secretRows = [
          {
            nativeTurnId: "turn-secret",
            payload: {
              role: "assistant",
              text: "",
              toolCalls: [
                {
                  id: "call_provider",
                  name: "mcp__kcode__maestro_provider_update",
                  arguments: JSON.stringify({
                    apiKey: providerKey,
                    baseUrl: "https://provider.example.test/v1",
                  }),
                },
              ],
            },
          },
          {
            nativeTurnId: "turn-secret",
            payload: {
              role: "assistant",
              text: "",
              toolCalls: [
                {
                  id: "call_wrapped",
                  name: "mcp__kcode__tool_call",
                  arguments: JSON.stringify({
                    name: "maestro_provider_update",
                    arguments: {
                      apiKey: wrappedKey,
                      baseUrl: "https://wrapped.example.test/v1",
                    },
                  }),
                },
              ],
            },
          },
          {
            nativeTurnId: "turn-edit",
            payload: {
              role: "assistant",
              text: "",
              toolCalls: [
                {
                  id: "call_edit",
                  name: "edit_file",
                  arguments: editArguments,
                },
              ],
            },
          },
        ];
        yield* store.append(key, secretRows);
        const rawSecret = yield* sql<{ readonly payloadJson: string }>`
          SELECT payload_json AS payloadJson FROM provider_transcript_entries
          WHERE provider_instance_id = 'openai-compatible' AND native_thread_id = 'native-1'
          ORDER BY sequence
        `;
        const rawSecretText = rawSecret
          .slice(rows.length)
          .map((row) => row.payloadJson)
          .join("\n");
        assert.notInclude(rawSecretText, providerKey);
        assert.notInclude(rawSecretText, wrappedKey);

        const loaded = yield* store.load(key);
        if (loaded === null) throw new Error("expected transcript rows");
        const loadedSecret = loaded.slice(rows.length);
        assert.equal(JSON.stringify(loadedSecret).includes(providerKey), false);
        assert.equal(JSON.stringify(loadedSecret).includes(wrappedKey), false);
        const providerPayload = loadedSecret[0]!.payload as {
          readonly toolCalls: ReadonlyArray<{ readonly arguments: string }>;
        };
        const providerArgs = JSON.parse(providerPayload.toolCalls[0]!.arguments) as {
          readonly apiKey: string;
          readonly baseUrl: string;
        };
        assert.equal(providerArgs.apiKey, "[REDACTED]");
        assert.equal(providerArgs.baseUrl, "https://provider.example.test/v1");

        const wrappedPayload = loadedSecret[1]!.payload as {
          readonly toolCalls: ReadonlyArray<{ readonly arguments: string }>;
        };
        const wrappedArgs = JSON.parse(wrappedPayload.toolCalls[0]!.arguments) as {
          readonly arguments: { readonly apiKey: string; readonly baseUrl: string };
        };
        assert.equal(wrappedArgs.arguments.apiKey, "[REDACTED]");
        assert.equal(wrappedArgs.arguments.baseUrl, "https://wrapped.example.test/v1");

        const editPayload = loadedSecret[2]!.payload as {
          readonly toolCalls: ReadonlyArray<{ readonly arguments: string }>;
        };
        assert.equal(editPayload.toolCalls[0]!.arguments, editArguments);
        const editArgs = JSON.parse(editPayload.toolCalls[0]!.arguments) as {
          readonly old_string: string;
          readonly new_string: string;
        };
        assert.equal(editArgs.old_string, 'apiKey: "x..."');
        assert.equal(editArgs.new_string, 'apiKey: "x..."');
        assert.deepStrictEqual(loadedSecret[2]!.payload, secretRows[2]!.payload);
      }),
    ),
  );

  it.effect("fails append before writing when the transcript header is missing", () =>
    inMemory((_sql, store) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          store.append(key, [{ nativeTurnId: "turn-1", payload: { role: "user" } }]),
        );
        assert.strictEqual(error._tag, "ProviderTranscriptError");
        assert.strictEqual(error.operation, "append");
        assert.isNull(yield* store.load(key));

        const emptyError = yield* Effect.flip(store.append(key, []));
        assert.strictEqual(emptyError.operation, "append");
        assert.isNull(yield* store.load(key));
      }),
    ),
  );

  it.effect(
    "truncates through the last row of a turn, fails on unknown turns, and keeps none",
    () =>
      inMemory((_sql, store) =>
        Effect.gen(function* () {
          yield* store.create(key);
          const rows = [
            { nativeTurnId: "turn-1", payload: { n: 1 } },
            { nativeTurnId: "turn-2", payload: { n: 2 } },
            { nativeTurnId: "turn-1", payload: { n: 3 } },
            { nativeTurnId: "turn-3", payload: { n: 4 } },
          ];
          yield* store.append(key, rows);

          const missing = yield* Effect.flip(store.truncateAfterTurn(key, "turn-missing"));
          assert.strictEqual(missing._tag, "ProviderTranscriptError");
          assert.strictEqual(missing.operation, "truncate");
          assert.deepStrictEqual(yield* store.load(key), rows);

          yield* store.truncateAfterTurn(key, "turn-1");
          assert.deepStrictEqual(yield* store.load(key), rows.slice(0, 3));

          yield* store.truncateAfterTurn(key, null);
          assert.deepStrictEqual(yield* store.load(key), []);
        }),
      ),
  );

  it.effect("returns a ProviderTranscriptError for corrupt stored payload JSON", () =>
    inMemory((sql, store) =>
      Effect.gen(function* () {
        yield* store.create(key);
        yield* store.append(key, [{ nativeTurnId: "turn-1", payload: { role: "user" } }]);
        yield* sql`
          UPDATE provider_transcript_entries
          SET payload_json = '{broken'
          WHERE provider_instance_id = 'openai-compatible' AND native_thread_id = 'native-1'
        `;
        const error = yield* Effect.flip(store.load(key));
        assert.strictEqual(error._tag, "ProviderTranscriptError");
        assert.strictEqual(error.operation, "load");
      }),
    ),
  );
});

it.layer(NodeServices.layer)("ProviderTranscriptStore restart", (it) => {
  it.effect("reads the same rows after closing and reopening the database file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-transcripts-" });
      const filename = path.join(directory, "state.sqlite");
      const rows = [
        { nativeTurnId: "turn-1", payload: { role: "user", text: "persisted" } },
        { nativeTurnId: "turn-2", payload: { role: "tool", output: "done" } },
      ];

      yield* withDatabase(filename, (sql) =>
        Effect.gen(function* () {
          const store = ProviderTranscriptStore.make(sql);
          yield* store.create(key);
          yield* store.append(key, rows);
        }),
      );

      yield* withDatabase(filename, (sql) =>
        Effect.gen(function* () {
          const store = ProviderTranscriptStore.make(sql);
          assert.deepStrictEqual(yield* store.load(key), rows);
        }),
      );
    }),
  );
});
