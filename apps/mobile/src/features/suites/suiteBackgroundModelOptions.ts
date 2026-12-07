import type { ModelSelection, ProviderInstanceId } from "@kcode/contracts";

import type { ModelOption } from "../../lib/modelOptions";

/**
 * The server ignores a background model from another provider, so only the Suite chat's own
 * models are offered.
 */
export function suiteBackgroundModelOptions(
  options: ReadonlyArray<ModelOption>,
  instanceId: ProviderInstanceId,
): ReadonlyArray<ModelOption> {
  return options.filter((option) => option.selection.instanceId === instanceId);
}

/** The default row means "the Suite chat's model", which the server stores as null. */
export function suiteBackgroundModelSelection(option: ModelOption | null): ModelSelection | null {
  return option === null
    ? null
    : { instanceId: option.selection.instanceId, model: option.selection.model };
}
