import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

export function useSuitePreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const sectionExpanded = loaded && preferencesResult.value.suitesSectionExpanded === true;
  const showArchived = loaded && preferencesResult.value.showArchivedSuites === true;
  const showSettled = loaded && preferencesResult.value.showSettledSuiteThreads === true;

  const toggleSection = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({ suitesSectionExpanded: current.suitesSectionExpanded !== true }),
    });
  };
  const setShowArchived = (value: boolean) => {
    if (!loaded) return;
    void savePreferences({ showArchivedSuites: value });
  };
  const setShowSettled = (value: boolean) => {
    if (!loaded) return;
    void savePreferences({ showSettledSuiteThreads: value });
  };

  return {
    loaded,
    sectionExpanded,
    showArchived,
    showSettled,
    toggleSection,
    setShowArchived,
    setShowSettled,
  } as const;
}
