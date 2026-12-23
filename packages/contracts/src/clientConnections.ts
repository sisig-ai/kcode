import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ClientConnectionSummary = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** "link": a full-access peer link. "shared": the desktop app shared its own connection. */
  source: Schema.Literals(["link", "shared"]),
  expiresAt: Schema.DateTimeUtc,
});
export type ClientConnectionSummary = typeof ClientConnectionSummary.Type;

export const ClientConnectionShareInput = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** Where the desktop app reaches it. This server runs on the same machine, so loopback is allowed. */
  urls: Schema.NonEmptyArray(TrimmedNonEmptyString),
  /** A one-time client pairing code minted there. */
  credential: TrimmedNonEmptyString,
});
export type ClientConnectionShareInput = typeof ClientConnectionShareInput.Type;

export const ClientConnectionUnshareInput = Schema.Struct({ environmentId: EnvironmentId });
export type ClientConnectionUnshareInput = typeof ClientConnectionUnshareInput.Type;

export const ClientConnectionPairInput = Schema.Struct({ environmentId: EnvironmentId });
export type ClientConnectionPairInput = typeof ClientConnectionPairInput.Type;
