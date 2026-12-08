/**
 * The ownership lease over shared coordinated state: which linked machine may write a scope, and the
 * rising epoch that fences a move from one machine to another.
 */
import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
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
  /** True for a lease the user took back by force; a forced epoch wins over any claim. */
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
