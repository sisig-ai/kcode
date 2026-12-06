import { ORCHESTRATION_WS_METHODS, type ModelSelection } from "@kcode/contracts";
import type * as Effect from "effect/Effect";

import type { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  type EnvironmentRpcFailure,
  type EnvironmentRpcSuccess,
  type EnvironmentRpcUnavailableError,
  request,
} from "../rpc/client.ts";

type EnsureMaestroTag = typeof ORCHESTRATION_WS_METHODS.ensureMaestro;

export type EnsureMaestroInput = {
  /** Only used when the server has to create a conversation. */
  readonly modelSelection?: ModelSelection;
};

export type EnsureMaestroResult = EnvironmentRpcSuccess<EnsureMaestroTag>;

export type EnsureMaestroFailure =
  | EnvironmentRpcFailure<EnsureMaestroTag>
  | EnvironmentRpcUnavailableError;

/**
 * Get-or-create the reserved Maestro project and its latest conversation.
 *
 * The server serializes this, so opening the Maestro panel from several clients
 * at once converges on one conversation instead of racing project creation.
 */
export const ensureMaestro = (
  input: EnsureMaestroInput = {},
): Effect.Effect<EnsureMaestroResult, EnsureMaestroFailure, EnvironmentSupervisor> =>
  request(ORCHESTRATION_WS_METHODS.ensureMaestro, input);
