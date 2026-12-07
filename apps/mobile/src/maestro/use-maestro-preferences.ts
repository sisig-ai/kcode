import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom, saveMobilePreferences } from "../state/preferences";
import { useAtomCommand } from "../state/use-atom-command";

export function useMaestroPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const showTraces = loaded && preferencesResult.value.showMaestroTraces === true;

  const setShowTraces = (value: boolean) => {
    if (!loaded) return;
    void savePreferences({ showMaestroTraces: value });
  };

  return { loaded, showTraces, setShowTraces } as const;
}
