import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId } from "@kcode/contracts";

import {
  useWiki,
  useWikiPage,
  useWikiRun,
  type WikiIndexState,
  type WikiPageState,
  type WikiRunState,
} from "../../knowledge/wiki/useWiki";
import { useSuiteWikiSource } from "./useSuiteWikiSource";

export type SuiteWikiIndexState = WikiIndexState;
export type SuiteWikiPageState = WikiPageState;
export type SuiteWikiRunState = WikiRunState;

export function useSuiteWiki(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
): { readonly state: SuiteWikiIndexState; readonly reload: () => void } {
  const source = useSuiteWikiSource(environmentId, suite);
  return useWiki(source);
}

export function useSuiteWikiPage(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
  slug: string | null,
): { readonly state: SuiteWikiPageState; readonly reload: () => void } {
  const source = useSuiteWikiSource(environmentId, suite);
  return useWikiPage(source, slug);
}

export function useSuiteWikiRun(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
  runId: string | null,
): { readonly state: SuiteWikiRunState; readonly reload: () => void } {
  const source = useSuiteWikiSource(environmentId, suite);
  return useWikiRun(source, runId);
}
