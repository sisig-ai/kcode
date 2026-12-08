/** Revocable static MCP API tokens, stored as hashes so a database read cannot reveal one. */
import {
  type McpApiToken,
  McpApiTokenAuthority,
  type McpApiTokenCreateInput,
  McpApiTokenId,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Stream from "effect/Stream";

import { base64UrlEncode } from "./utils.ts";

const TOKEN_PREFIX = "kcode_mcp_";
/** Enough of `kcode_mcp_<random>` for a person to tell two tokens apart in a list. */
const TOKEN_PREFIX_LENGTH = 12;
/** A used token writes its last use at most this often, so a busy caller cannot fill the WAL. */
const LAST_USED_REFRESH_MINUTES = 1;

export class McpApiTokenStoreError extends Schema.TaggedError<McpApiTokenStoreError>()(
  "McpApiTokenStoreError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to read or write MCP API tokens.";
  }
}

const McpApiTokenRow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  authority: McpApiTokenAuthority,
  prefix: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  lastUsedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
});
type McpApiTokenRow = typeof McpApiTokenRow.Type;

const SecretInput = Schema.Struct({ secret: Schema.String });
const IdInput = Schema.Struct({ id: Schema.String });

const toStoreError = (operation: string) => (cause: unknown) =>
  new McpApiTokenStoreError({ operation, cause });

const toMcpApiToken = (row: McpApiTokenRow): McpApiToken => ({
  id: McpApiTokenId.make(row.id),
  label: row.label,
  authority: row.authority,
  prefix: row.prefix,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  lastUsedAt: row.lastUsedAt,
});

export class McpApiTokenStore extends Context.Service<
  McpApiTokenStore,
  {
    readonly create: (
      input: McpApiTokenCreateInput,
    ) => Effect.Effect<
      { readonly token: McpApiToken; readonly secret: string },
      McpApiTokenStoreError
    >;
    readonly list: () => Effect.Effect<ReadonlyArray<McpApiToken>, McpApiTokenStoreError>;
    readonly revoke: (id: McpApiTokenId) => Effect.Effect<boolean, McpApiTokenStoreError>;
    readonly authenticate: (
      secret: string,
    ) => Effect.Effect<Option.Option<McpApiToken>, McpApiTokenStoreError>;
    readonly awaitRevocation: (id: McpApiTokenId) => Effect.Effect<void, McpApiTokenStoreError>;
  }
>()("kcode/auth/McpApiTokenStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const revocations = yield* PubSub.unbounded<string>();

  const sha256Hex = (value: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map((hash) => Hex.encode(hash)));

  const selectTokens = sql`
    SELECT
      token_id AS "id",
      label AS "label",
      authority_mode AS "authority",
      token_prefix AS "prefix",
      created_at AS "createdAt",
      expires_at AS "expiresAt",
      last_used_at AS "lastUsedAt",
      revoked_at AS "revokedAt"
    FROM mcp_api_tokens
  `;

  const tokenRows = SqlSchema.findAll({
    Request: Schema.Struct({}),
    Result: McpApiTokenRow,
    execute: () =>
      sql`
        ${selectTokens}
        WHERE revoked_at IS NULL
        ORDER BY created_at DESC, token_id DESC
      `,
  });

  const tokenByHash = SqlSchema.findOneOption({
    Request: SecretInput,
    Result: McpApiTokenRow,
    execute: ({ secret }) =>
      sql`
        ${selectTokens}
        WHERE token_hash = ${secret}
      `,
  });

  const tokenRevoked = SqlSchema.findOneOption({
    Request: IdInput,
    Result: Schema.Struct({ revoked: Schema.Int }),
    execute: ({ id }) =>
      sql`
        SELECT (revoked_at IS NOT NULL) AS "revoked"
        FROM mcp_api_tokens
        WHERE token_id = ${id}
      `,
  });

  const create: McpApiTokenStore["Service"]["create"] = Effect.fn("McpApiTokenStore.create")(
    function* (input) {
      const now = yield* DateTime.now;
      const createdAt = DateTime.formatIso(now);
      const expiresAt =
        input.expiresInDays === undefined || input.expiresInDays === null
          ? null
          : DateTime.formatIso(DateTime.add(now, { days: input.expiresInDays }));
      const id = McpApiTokenId.make(`mcp_${base64UrlEncode(yield* random.randomBytes(16))}`);
      const secret = `${TOKEN_PREFIX}${base64UrlEncode(yield* random.randomBytes(32))}`;
      const tokenHash = yield* sha256Hex(secret);
      const token: McpApiToken = {
        id,
        label: input.label,
        authority: input.authority,
        prefix: secret.slice(0, TOKEN_PREFIX_LENGTH),
        createdAt,
        expiresAt,
        lastUsedAt: null,
      };
      yield* sql`
        INSERT INTO mcp_api_tokens (
          token_id,
          label,
          token_hash,
          token_prefix,
          authority_mode,
          created_at,
          expires_at,
          last_used_at,
          revoked_at
        )
        VALUES (
          ${token.id},
          ${token.label},
          ${tokenHash},
          ${token.prefix},
          ${token.authority},
          ${token.createdAt},
          ${token.expiresAt},
          NULL,
          NULL
        )
      `.pipe(Effect.mapError(toStoreError("McpApiTokenStore.create:query")));
      return { token, secret };
    },
  );

  const list: McpApiTokenStore["Service"]["list"] = () =>
    tokenRows({}).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toStoreError("McpApiTokenStore.list:query")),
      Effect.map((rows) => rows.map(toMcpApiToken)),
    );

  const revoke: McpApiTokenStore["Service"]["revoke"] = Effect.fn("McpApiTokenStore.revoke")(
    function* (id) {
      const now = yield* DateTime.now;
      const rows = yield* sql<{ readonly id: string }>`
        UPDATE mcp_api_tokens
        SET revoked_at = ${DateTime.formatIso(now)}
        WHERE token_id = ${id}
          AND revoked_at IS NULL
        RETURNING token_id AS "id"
      `.pipe(Effect.mapError(toStoreError("McpApiTokenStore.revoke:query")));
      if (rows.length === 0) return false;
      yield* PubSub.publish(revocations, id);
      return true;
    },
  );

  const authenticate: McpApiTokenStore["Service"]["authenticate"] = Effect.fn(
    "McpApiTokenStore.authenticate",
  )(function* (secret) {
    if (!secret.startsWith(TOKEN_PREFIX)) return Option.none<McpApiToken>();
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const staleBefore = DateTime.formatIso(
      DateTime.subtract(now, { minutes: LAST_USED_REFRESH_MINUTES }),
    );
    const tokenHash = yield* sha256Hex(secret);
    const row = yield* tokenByHash({ secret: tokenHash }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toStoreError("McpApiTokenStore.authenticate:query")),
    );
    if (Option.isNone(row)) return Option.none<McpApiToken>();
    const token = row.value;
    if (token.revokedAt !== null) return Option.none<McpApiToken>();
    if (token.expiresAt !== null && token.expiresAt <= nowIso) return Option.none<McpApiToken>();
    // A minute-old timestamp is enough for the list; rewriting it on every request would grow the WAL.
    if (token.lastUsedAt === null || token.lastUsedAt <= staleBefore) {
      yield* sql`
        UPDATE mcp_api_tokens
        SET last_used_at = ${nowIso}
        WHERE token_id = ${token.id}
          AND (last_used_at IS NULL OR last_used_at <= ${staleBefore})
      `.pipe(Effect.mapError(toStoreError("McpApiTokenStore.authenticate:lastUsed")));
      return Option.some(toMcpApiToken({ ...token, lastUsedAt: nowIso }));
    }
    return Option.some(toMcpApiToken(token));
  });

  const awaitRevocation: McpApiTokenStore["Service"]["awaitRevocation"] = Effect.fn(
    "McpApiTokenStore.awaitRevocation",
  )(function* (id) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(revocations);
        // Subscribe first, then read: a revoke between the two is either seen here or published
        // to the subscription, never lost.
        const revoked = yield* tokenRevoked({ id }).pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(toStoreError("McpApiTokenStore.awaitRevocation:query")),
        );
        if (Option.isNone(revoked) || revoked.value.revoked !== 0) return;
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.takeUntil((revokedId) => revokedId === id),
          Stream.runDrain,
        );
      }),
    );
  });

  return {
    create,
    list,
    revoke,
    authenticate,
    awaitRevocation,
  } satisfies McpApiTokenStore["Service"];
});

export const layer = Layer.effect(McpApiTokenStore, make);
