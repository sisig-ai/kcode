import type { EnvironmentId } from "@kcode/contracts";

import { useMaestroStore } from "~/maestroStore";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";

export interface MaestroEnvironment {
  readonly environmentId: EnvironmentId | null;
  readonly environmentOptions: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  readonly setActiveEnvironmentId: (environmentId: EnvironmentId) => void;
}

/**
 * Resolves the environment the dock and the popped-out window talk to. The
 * stored choice wins only while that environment is still live.
 */
export function useMaestroEnvironment(): MaestroEnvironment {
  const storedEnvironmentId = useMaestroStore((state) => state.activeEnvironmentId);
  const setActiveEnvironmentId = useMaestroStore((state) => state.setActiveEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();

  const environmentOptions = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
  }));

  const storedIsLive =
    storedEnvironmentId !== null &&
    environmentOptions.some((option) => option.environmentId === storedEnvironmentId);

  return {
    environmentId: storedIsLive
      ? storedEnvironmentId
      : (primaryEnvironmentId ?? environmentOptions[0]?.environmentId ?? null),
    environmentOptions,
    setActiveEnvironmentId,
  };
}
