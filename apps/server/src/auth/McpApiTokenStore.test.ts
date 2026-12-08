import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpApiTokenStore from "./McpApiTokenStore.ts";

const layerStore = McpApiTokenStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("McpApiTokenStore.layer", (it) => {
  it.effect("returns the secret once and stores only its hash", () =>
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const sql = yield* SqlClient.SqlClient;

      const created = yield* store.create({
        label: "Grok Bot",
        authority: "unattended",
        expiresInDays: null,
      });

      expect(created.secret.startsWith("kcode_mcp_")).toBe(true);
      expect(created.token.prefix).toBe(created.secret.slice(0, 12));
      expect(created.token.expiresAt).toBeNull();
      expect(created.token.lastUsedAt).toBeNull();

      const rows = yield* sql<{
        readonly tokenHash: string;
        readonly tokenPrefix: string;
        readonly authority: string;
      }>`
        SELECT
          token_hash AS "tokenHash",
          token_prefix AS "tokenPrefix",
          authority_mode AS "authority"
        FROM mcp_api_tokens
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(rows[0]!.tokenHash).not.toBe(created.secret);
      expect(rows[0]!.tokenPrefix).toBe(created.token.prefix);
      expect(rows[0]!.authority).toBe("unattended");
      expect(JSON.stringify(rows)).not.toContain(created.secret);

      const listed = yield* store.list();
      expect(listed).toEqual([created.token]);
      expect(JSON.stringify(listed)).not.toContain(created.secret);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("authenticates a live secret and rejects a wrong or foreign one", () =>
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const created = yield* store.create({ label: "Grok Bot", authority: "delegated" });

      const found = yield* store.authenticate(created.secret);
      expect(Option.isSome(found)).toBe(true);
      expect(Option.getOrThrow(found).id).toBe(created.token.id);

      expect(yield* store.authenticate(`${created.secret}x`)).toEqual(Option.none());
      expect(yield* store.authenticate("kcode_session_token_without_prefix")).toEqual(
        Option.none(),
      );
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("rejects a revoked token and completes awaitRevocation", () =>
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const created = yield* store.create({ label: "Grok Bot", authority: "unattended" });

      const waiting = yield* store.awaitRevocation(created.token.id).pipe(Effect.forkChild);
      expect(yield* store.revoke(created.token.id)).toBe(true);
      yield* Fiber.join(waiting);

      expect(yield* store.authenticate(created.secret)).toEqual(Option.none());
      expect(yield* store.list()).toEqual([]);
      expect(yield* store.revoke(created.token.id)).toBe(false);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("completes awaitRevocation for an already revoked or missing token", () =>
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const created = yield* store.create({ label: "Grok Bot", authority: "unattended" });
      yield* store.revoke(created.token.id);

      yield* store.awaitRevocation(created.token.id);
      yield* store.awaitRevocation(created.token.id);
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("rejects a token after its lifetime ends", () =>
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const created = yield* store.create({
        label: "Grok Bot",
        authority: "delegated",
        expiresInDays: 1,
      });
      expect(created.token.expiresAt).not.toBeNull();

      expect(Option.isSome(yield* store.authenticate(created.secret))).toBe(true);
      yield* TestClock.adjust("2 days");
      expect(yield* store.authenticate(created.secret)).toEqual(Option.none());
    }).pipe(Effect.provide(layerStore)),
  );

  it.effect("records last use at most once a minute", () =>
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const created = yield* store.create({ label: "Grok Bot", authority: "unattended" });
      expect(created.token.lastUsedAt).toBeNull();

      yield* store.authenticate(created.secret);
      const first = Option.getOrThrow(yield* store.authenticate(created.secret));
      expect(first.lastUsedAt).not.toBeNull();

      yield* TestClock.adjust("30 seconds");
      yield* store.authenticate(created.secret);
      expect(Option.getOrThrow(yield* store.authenticate(created.secret)).lastUsedAt).toBe(
        first.lastUsedAt,
      );

      yield* TestClock.adjust("2 minutes");
      yield* store.authenticate(created.secret);
      const refreshed = Option.getOrThrow(yield* store.authenticate(created.secret));
      expect(refreshed.lastUsedAt).not.toBe(first.lastUsedAt);
    }).pipe(Effect.provide(layerStore)),
  );
});
