import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId } from "@kcode/contracts";

import { WikiCatalog, type WikiCatalogProps } from "../../knowledge/wiki/WikiCatalog";
import { useSuiteWikiSource } from "./useSuiteWikiSource";

export function SuiteWikiCatalog({
  environmentId,
  suite,
  ...props
}: Omit<WikiCatalogProps, "source"> & {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const source = useSuiteWikiSource(environmentId, suite);
  return <WikiCatalog source={source} {...props} />;
}
