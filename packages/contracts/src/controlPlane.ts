/**
 * The ownership lease over shared coordinated state: which linked machine may write a scope, the
 * rising epoch that fences a move from one machine to another, and the wire contracts a client and
 * a linked machine inspect that state through.
 */
import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** `suite:<suiteId>`, and later `maestro`. */
export const ControlPlaneScopeId = TrimmedNonEmptyString.pipe(Schema.brand("ControlPlaneScopeId"));
export type ControlPlaneScopeId = typeof ControlPlaneScopeId.Type;

/**
 * `active` is owned and writable here, `draining` accepted a move out and still writes, `sealed` is
 * frozen until the move commits or aborts, and `standby` means another machine owns the scope.
 */
export const ControlPlaneLeaseState = Schema.Literals(["active", "draining", "sealed", "standby"]);
export type ControlPlaneLeaseState = typeof ControlPlaneLeaseState.Type;

export const ControlPlaneLease = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  epoch: Schema.Int,
  ownerEnvironmentId: EnvironmentId,
  state: ControlPlaneLeaseState,
  transferId: Schema.NullOr(Schema.String),
  transferPeerEnvironmentId: Schema.NullOr(EnvironmentId),
  updatedAt: IsoDateTime,
});
export type ControlPlaneLease = typeof ControlPlaneLease.Type;

export const ControlPlaneEpoch = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  epoch: Schema.Int,
  ownerEnvironmentId: EnvironmentId,
  /** True for an epoch the user took back with the break-glass force unlock. */
  forced: Schema.Boolean,
  startedAt: IsoDateTime,
});
export type ControlPlaneEpoch = typeof ControlPlaneEpoch.Type;

export const ControlPlaneErrorReason = Schema.Literals([
  "not_owner",
  "move_in_progress",
  "stale_epoch",
  "unknown_transfer",
  "transfer_aborted",
  "not_found",
  "preflight_failed",
  "peer_unavailable",
  "import_failed",
]);
export type ControlPlaneErrorReason = typeof ControlPlaneErrorReason.Type;

export class ControlPlaneError extends Schema.TaggedError<ControlPlaneError>()(
  "ControlPlaneError",
  {
    reason: ControlPlaneErrorReason,
    message: Schema.String,
    scopeId: Schema.optional(ControlPlaneScopeId),
    ownerEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  },
) {}

export const ControlPlaneTransferStatus = Schema.Literals([
  "preparing",
  "waiting_for_turn",
  "sealing",
  "exporting",
  "importing",
  "committing",
  "done",
  "failed",
  "aborted",
]);
export type ControlPlaneTransferStatus = typeof ControlPlaneTransferStatus.Type;

/** A move of one scope from its owner to the machine running the transfer. */
export const ControlPlaneTransfer = Schema.Struct({
  transferId: Schema.String,
  scopeId: ControlPlaneScopeId,
  sourceEnvironmentId: EnvironmentId,
  status: ControlPlaneTransferStatus,
  error: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ControlPlaneTransfer = typeof ControlPlaneTransfer.Type;

/** A scope on this machine, as the ControlPlane subscription reports it. */
export const ControlPlaneScope = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  suiteId: Schema.NullOr(Schema.String),
  title: Schema.String,
  color: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.NullOr(Schema.String)),
  lease: ControlPlaneLease,
  epochs: Schema.Array(ControlPlaneEpoch),
  /** The move this machine is driving to take the scope, while there is one. */
  incomingTransfer: Schema.NullOr(ControlPlaneTransfer),
});
export type ControlPlaneScope = typeof ControlPlaneScope.Type;

/**
 * A machine this server is linked to, by name. A client that sees a Suite owned elsewhere can name
 * the owner from this without a peer listing, which asks every peer over the network.
 */
export const ControlPlaneMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type ControlPlaneMachine = typeof ControlPlaneMachine.Type;

export const ControlPlaneSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  scopes: Schema.Array(ControlPlaneScope),
  /** The linked machines' names, as this server stores them. */
  machines: Schema.Array(ControlPlaneMachine).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type ControlPlaneSnapshot = typeof ControlPlaneSnapshot.Type;

/** A scope as a linked machine reports it, without the epoch trail only its owner keeps. */
export const ControlPlanePeerScope = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  suiteId: Schema.NullOr(Schema.String),
  title: Schema.String,
  color: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.NullOr(Schema.String)),
  lease: ControlPlaneLease,
});
export type ControlPlanePeerScope = typeof ControlPlanePeerScope.Type;

export const ControlPlanePeer = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  reachable: Schema.Boolean,
  serverVersion: Schema.NullOr(Schema.String),
  /** The peer's capability flag; an old build answers nothing here. */
  controlPlane: Schema.Boolean,
  /** This machine's link to the peer is full-access, so it may drive a move there. */
  linkHereFullAccess: Schema.Boolean,
  /** The peer says its link back here is full-access; null while that is unknown. */
  linkBackFullAccess: Schema.NullOr(Schema.Boolean),
  scopes: Schema.Array(ControlPlanePeerScope),
  error: Schema.NullOr(Schema.String),
});
export type ControlPlanePeer = typeof ControlPlanePeer.Type;

export const ControlPlanePeers = Schema.Struct({
  peers: Schema.Array(ControlPlanePeer),
});
export type ControlPlanePeers = typeof ControlPlanePeers.Type;

export const ControlPlaneBlockerCode = Schema.Literals([
  "no_link",
  "link_not_full_access",
  "no_link_back",
  "peer_unreachable",
  "peer_old_build",
  "member_no_link",
  "member_old_build",
  "move_in_progress",
  "already_owner",
  "not_found",
]);
export type ControlPlaneBlockerCode = typeof ControlPlaneBlockerCode.Type;

/** Why a move cannot start here, named so a client can offer the fix rather than parse prose. */
export const ControlPlaneBlocker = Schema.Struct({
  code: ControlPlaneBlockerCode,
  message: Schema.String,
  environmentId: Schema.optional(EnvironmentId),
});
export type ControlPlaneBlocker = typeof ControlPlaneBlocker.Type;

export const ControlPlanePreflight = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  sourceEnvironmentId: EnvironmentId,
  ok: Schema.Boolean,
  blockers: Schema.Array(ControlPlaneBlocker),
  warnings: Schema.Array(Schema.String),
  runningTurn: Schema.Boolean,
});
export type ControlPlanePreflight = typeof ControlPlanePreflight.Type;

export const ControlPlanePreflightInput = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  sourceEnvironmentId: EnvironmentId,
});
export type ControlPlanePreflightInput = typeof ControlPlanePreflightInput.Type;

export const ControlPlaneTransplantInput = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  sourceEnvironmentId: EnvironmentId,
});
export type ControlPlaneTransplantInput = typeof ControlPlaneTransplantInput.Type;

export const ControlPlaneTransplantResult = Schema.Struct({
  transferId: Schema.String,
});
export type ControlPlaneTransplantResult = typeof ControlPlaneTransplantResult.Type;

export const ControlPlaneResolveWaitAction = Schema.Literals(["move_now", "keep_here"]);
export type ControlPlaneResolveWaitAction = typeof ControlPlaneResolveWaitAction.Type;

export const ControlPlaneResolveWaitInput = Schema.Struct({
  scopeId: ControlPlaneScopeId,
  action: ControlPlaneResolveWaitAction,
});
export type ControlPlaneResolveWaitInput = typeof ControlPlaneResolveWaitInput.Type;

export const ControlPlaneForceUnlockInput = Schema.Struct({
  scopeId: ControlPlaneScopeId,
});
export type ControlPlaneForceUnlockInput = typeof ControlPlaneForceUnlockInput.Type;

/** The MCP tool a machine drives a peer's side of a move with. */
export const KCODE_CONTROL_PLANE_MOVE_TOOL = "kcode_control_plane_move";

const ControlPlaneMoveCaller = {
  callerEnvironmentId: EnvironmentId,
} as const;

const ControlPlaneMoveTransfer = {
  scopeId: ControlPlaneScopeId,
  transferId: Schema.String,
} as const;

export const ControlPlaneMoveToolInput = Schema.Union([
  Schema.Struct({ ...ControlPlaneMoveCaller, action: Schema.Literal("describe") }),
  Schema.Struct({
    ...ControlPlaneMoveCaller,
    action: Schema.Literal("prepare"),
    ...ControlPlaneMoveTransfer,
    expectEpoch: Schema.Int,
  }),
  Schema.Struct({
    ...ControlPlaneMoveCaller,
    action: Schema.Literal("seal"),
    ...ControlPlaneMoveTransfer,
    waitMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50_000 })),
  }),
  Schema.Struct({
    ...ControlPlaneMoveCaller,
    action: Schema.Literal("export"),
    ...ControlPlaneMoveTransfer,
  }),
  Schema.Struct({
    ...ControlPlaneMoveCaller,
    action: Schema.Literal("commit"),
    ...ControlPlaneMoveTransfer,
    newEpoch: Schema.Int,
  }),
  Schema.Struct({
    ...ControlPlaneMoveCaller,
    action: Schema.Literal("abort"),
    ...ControlPlaneMoveTransfer,
  }),
  Schema.Struct({
    ...ControlPlaneMoveCaller,
    action: Schema.Literal("move_now"),
    ...ControlPlaneMoveTransfer,
  }),
  Schema.Struct({
    ...ControlPlaneMoveCaller,
    action: Schema.Literal("announce"),
    scopeId: ControlPlaneScopeId,
    epoch: Schema.Int,
    ownerEnvironmentId: EnvironmentId,
    state: ControlPlaneLeaseState,
  }),
]);
export type ControlPlaneMoveToolInput = typeof ControlPlaneMoveToolInput.Type;

export const ControlPlaneMoveDescribe = Schema.Struct({
  environmentId: EnvironmentId,
  serverVersion: Schema.String,
  scopes: Schema.Array(ControlPlanePeerScope),
  fullAccessLinkTo: Schema.Array(EnvironmentId),
});
export type ControlPlaneMoveDescribe = typeof ControlPlaneMoveDescribe.Type;

export const ControlPlaneMoveToolResult = Schema.Struct({
  lease: Schema.optional(ControlPlaneLease),
  runningTurn: Schema.optional(Schema.Boolean),
  sealed: Schema.optional(Schema.Boolean),
  aborted: Schema.optional(Schema.Boolean),
  steppedDown: Schema.optional(Schema.Boolean),
  describe: Schema.optional(ControlPlaneMoveDescribe),
  /** The Suite snapshot payload; the server that imports it validates the shape. */
  snapshot: Schema.optional(Schema.Unknown),
  error: Schema.optional(
    Schema.Struct({ reason: ControlPlaneErrorReason, message: Schema.String }),
  ),
});
export type ControlPlaneMoveToolResult = typeof ControlPlaneMoveToolResult.Type;

const SUITE_SCOPE_PREFIX = "suite:";

export function suiteScopeId(suiteId: string): ControlPlaneScopeId {
  return ControlPlaneScopeId.make(`${SUITE_SCOPE_PREFIX}${suiteId}`);
}

export function suiteIdOfScope(scopeId: string): string | null {
  if (!scopeId.startsWith(SUITE_SCOPE_PREFIX)) return null;
  const suiteId = scopeId.slice(SUITE_SCOPE_PREFIX.length);
  return suiteId.length === 0 ? null : suiteId;
}

/** Positive when `left` wins: a higher epoch, then the lexicographically greater owner id. */
export function compareLeases(
  left: { readonly epoch: number; readonly ownerEnvironmentId: string },
  right: { readonly epoch: number; readonly ownerEnvironmentId: string },
): number {
  if (left.epoch !== right.epoch) return left.epoch < right.epoch ? -1 : 1;
  if (left.ownerEnvironmentId === right.ownerEnvironmentId) return 0;
  return left.ownerEnvironmentId < right.ownerEnvironmentId ? -1 : 1;
}
