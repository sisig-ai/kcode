import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId } from "@kcode/contracts";

import { WikiRunPanel } from "../../knowledge/wiki/WikiRunPanel";
import { useSuiteWikiSource } from "./useSuiteWikiSource";

export function SuiteWikiRunPanel({
  environmentId,
  suite,
  runId,
  state,
  onChanged,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly runId: string;
  readonly state: Parameters<typeof WikiRunPanel>[0]["state"];
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const source = useSuiteWikiSource(environmentId, suite);
  return (
    <WikiRunPanel
      source={source}
      runId={runId}
      state={state}
      onChanged={onChanged}
      onClose={onClose}
    />
  );
}
