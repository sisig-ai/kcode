/** Revocable static MCP API tokens for external callers that cannot run the OAuth flow. */
import { McpApiTokenId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import * as Schema from "effect/Schema";

/** A token that acts on its own, or delegates everything a signed-in client could do. */
export const McpApiTokenAuthority = Schema.Literals(["delegated", "unattended"]);
export type McpApiTokenAuthority = typeof McpApiTokenAuthority.Type;

const MCP_API_TOKEN_LABEL_MAX_LENGTH = 80;
const MCP_API_TOKEN_MAX_LIFETIME_DAYS = 3650;

const McpApiTokenLabel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MCP_API_TOKEN_LABEL_MAX_LENGTH),
);

/**
 * What the settings list shows about a token: its label, its authority, and the first
 * characters of the secret so a person can tell tokens apart. Never the hash or the secret.
 */
export const McpApiToken = Schema.Struct({
  id: McpApiTokenId,
  label: McpApiTokenLabel,
  authority: McpApiTokenAuthority,
  /** The first 12 characters of the secret, shown for identification only. */
  prefix: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  lastUsedAt: Schema.NullOr(Schema.String),
});
export type McpApiToken = typeof McpApiToken.Type;

export const McpApiTokenCreateInput = Schema.Struct({
  label: McpApiTokenLabel,
  authority: McpApiTokenAuthority,
  /** Null or absent means the token never expires. */
  expiresInDays: Schema.optionalKey(
    Schema.NullOr(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MCP_API_TOKEN_MAX_LIFETIME_DAYS })),
    ),
  ),
});
export type McpApiTokenCreateInput = typeof McpApiTokenCreateInput.Type;

export const McpApiTokenCreateResult = Schema.Struct({
  token: McpApiToken,
  /** The plaintext secret. Shown once; the server stores only its hash. */
  secret: Schema.String,
});
export type McpApiTokenCreateResult = typeof McpApiTokenCreateResult.Type;

export const McpApiTokenListResult = Schema.Struct({
  tokens: Schema.Array(McpApiToken),
});
export type McpApiTokenListResult = typeof McpApiTokenListResult.Type;

export const McpApiTokenRevokeInput = Schema.Struct({ id: McpApiTokenId });
export type McpApiTokenRevokeInput = typeof McpApiTokenRevokeInput.Type;

export const McpApiTokenRevokeResult = Schema.Struct({ revoked: Schema.Boolean });
export type McpApiTokenRevokeResult = typeof McpApiTokenRevokeResult.Type;

export class McpApiTokenError extends Schema.TaggedError<McpApiTokenError>()("McpApiTokenError", {
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}
