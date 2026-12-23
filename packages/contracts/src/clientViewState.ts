import * as Schema from "effect/Schema";

/** View state every client of one server shares. Values are the JSON or plain strings the web app stores. */
export const CLIENT_VIEW_STATE_KEYS = [
  "customThemes",
  "theme",
  "themeAppearanceMode",
  "themeFollowSystem",
  "themeHalves",
  "projectExpandedById",
  "projectOrder",
  "sidebarProjectScopeKeys",
  "sidebarExcludedEnvironmentIds",
  "suitesExpanded",
  "suitesSectionCollapsed",
  "threadsSectionCollapsed",
  "settledExpanded",
  "snoozedExpanded",
] as const;
export const ClientViewStateKey = Schema.Literals(CLIENT_VIEW_STATE_KEYS);
export type ClientViewStateKey = typeof ClientViewStateKey.Type;

export const CLIENT_VIEW_STATE_VALUE_MAX_LENGTH = 262_144;

export const ClientViewStateEntry = Schema.Struct({
  key: ClientViewStateKey,
  /** null: the client removed the stored value, so its default applies. */
  value: Schema.NullOr(Schema.String.check(Schema.isMaxLength(CLIENT_VIEW_STATE_VALUE_MAX_LENGTH))),
  /** Assigned by the server; grows by one with each accepted write to any key. */
  rev: Schema.Int,
});
export type ClientViewStateEntry = typeof ClientViewStateEntry.Type;

export const ClientViewStateSetInput = Schema.Struct({
  key: ClientViewStateKey,
  value: ClientViewStateEntry.fields.value,
  /** Only write when the server has no entry for this key yet. */
  onlyIfMissing: Schema.optionalKey(Schema.Boolean),
});
export type ClientViewStateSetInput = typeof ClientViewStateSetInput.Type;

export const ClientViewStateSetResult = Schema.Struct({ entry: ClientViewStateEntry });
export type ClientViewStateSetResult = typeof ClientViewStateSetResult.Type;

export const ClientViewStateEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), entries: Schema.Array(ClientViewStateEntry) }),
  Schema.Struct({ type: Schema.Literal("changed"), entry: ClientViewStateEntry }),
]);
export type ClientViewStateEvent = typeof ClientViewStateEvent.Type;

export class ClientViewStateError extends Schema.TaggedError<ClientViewStateError>()(
  "ClientViewStateError",
  { message: Schema.String },
) {}
