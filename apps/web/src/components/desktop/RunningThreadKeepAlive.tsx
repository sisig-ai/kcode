import { useAtomMount } from "@effect/atom-react";
import type { Atom } from "effect/reactivity";

import { runningThreadKeepAliveAtom } from "../../state/threads";

function RunningThreadKeepAliveAtomMount<A>({ atom }: { readonly atom: Atom.Atom<A> }) {
  useAtomMount(atom);
  return null;
}

export function RunningThreadKeepAlive() {
  return <RunningThreadKeepAliveAtomMount atom={runningThreadKeepAliveAtom} />;
}
