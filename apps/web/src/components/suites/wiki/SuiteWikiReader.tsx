import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId } from "@kcode/contracts";

import { WikiReader, type WikiReaderProps } from "../../knowledge/wiki/WikiReader";
import { useSuiteWikiSource } from "./useSuiteWikiSource";

export function SuiteWikiReader({
  environmentId,
  suite,
  ...props
}: Omit<WikiReaderProps, "source"> & {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const source = useSuiteWikiSource(environmentId, suite);
  return <WikiReader source={source} {...props} />;
}
