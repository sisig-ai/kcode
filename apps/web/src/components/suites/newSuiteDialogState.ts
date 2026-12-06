import { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";

/**
 * The command palette and the sidebar header both open the same dialog, and the palette closes
 * as its command runs, so the open state lives outside both.
 */
const newSuiteDialogOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("suites:new-dialog-open"),
);

export function openNewSuiteDialog(): void {
  appAtomRegistry.set(newSuiteDialogOpenAtom, true);
}

export function setNewSuiteDialogOpen(open: boolean): void {
  appAtomRegistry.set(newSuiteDialogOpenAtom, open);
}

export function useNewSuiteDialogOpen(): boolean {
  return useAtomValue(newSuiteDialogOpenAtom);
}
