import { scopeThreadRef, scopedThreadKey } from "@kcode/client-runtime/environment";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";

/**
 * Suite members live under their Suite, so the regular Home groups leave them out. A search
 * still lists them, since every match is shown in one flat list and the Suite is not on screen.
 */
export function homeThreadsForList(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  suiteMemberKeys: ReadonlySet<string>,
  searching: boolean,
): ReadonlyArray<EnvironmentThreadShell> {
  if (searching || suiteMemberKeys.size === 0) return threads;
  return threads.filter(
    (thread) =>
      !suiteMemberKeys.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
}
