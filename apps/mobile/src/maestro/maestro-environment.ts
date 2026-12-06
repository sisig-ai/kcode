import type { EnvironmentConnectionPhase } from "@kcode/client-runtime/connection";
import type { EnvironmentId } from "@kcode/contracts";

/** Minimal environment shape needed to pick the Maestro target. */
export interface MaestroEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly isEnabled: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
}

/**
 * Which environment's Maestro the sheet talks to.
 *
 * The FAB passes the environment of the thread route it floats over; without
 * that hint (home, settings, project lists) prefer a connected environment so
 * the first open does not race a disabled machine.
 */
export function resolveMaestroEnvironmentId(input: {
  readonly requested: EnvironmentId | null;
  readonly environments: ReadonlyArray<MaestroEnvironmentCandidate>;
}): EnvironmentId | null {
  const candidates = input.environments;
  if (input.requested !== null && candidates.some((c) => c.environmentId === input.requested)) {
    return input.requested;
  }
  const enabled = candidates.filter((candidate) => candidate.isEnabled);
  const connected = enabled.find((candidate) => candidate.connectionState === "connected");
  if (connected !== undefined) return connected.environmentId;
  const connecting = enabled.find(
    (candidate) =>
      candidate.connectionState === "connecting" || candidate.connectionState === "reconnecting",
  );
  if (connecting !== undefined) return connecting.environmentId;
  return enabled[0]?.environmentId ?? candidates[0]?.environmentId ?? null;
}
