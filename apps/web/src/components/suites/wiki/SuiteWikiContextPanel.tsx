import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId } from "@kcode/contracts";

import { WikiContextPanel } from "../../knowledge/wiki/WikiContextPanel";
import { useSuiteWikiSource } from "./useSuiteWikiSource";

export function SuiteWikiContextPanel({
  environmentId,
  suite,
  page,
  pages,
  onOpenSlug,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly page: Parameters<typeof WikiContextPanel>[0]["page"];
  readonly pages: Parameters<typeof WikiContextPanel>[0]["pages"];
  readonly onOpenSlug: (slug: string) => void;
}) {
  const source = useSuiteWikiSource(environmentId, suite);
  return <WikiContextPanel source={source} page={page} pages={pages} onOpenSlug={onOpenSlug} />;
}
