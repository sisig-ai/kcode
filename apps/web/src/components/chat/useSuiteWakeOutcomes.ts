import { useAtomValue } from "@effect/atom-react";
import { isSuiteWakeMessageId } from "@kcode/shared/suiteWakeMessage";
import { Atom } from "effect/reactivity";

import { suitesValueAtom } from "../../state/suites";
import type { SuiteWakeOutcome } from "./MessagesTimeline.logic";

/**
 * What the server recorded for each background check, keyed by its wake message
 * id. An empty map off a Suite, so the timeline reads it as any other optional
 * input.
 */
const suiteWakeOutcomesAtom = Atom.make((get): ReadonlyMap<string, SuiteWakeOutcome> => {
  const byMessageId = new Map<string, SuiteWakeOutcome>();
  for (const suite of get(suitesValueAtom)) {
    for (const activity of suite.activity) {
      if (!isSuiteWakeMessageId(activity.messageId)) continue;
      byMessageId.set(activity.messageId, {
        outcome: activity.outcome,
        summary: activity.summary,
      });
    }
  }
  return byMessageId;
}).pipe(Atom.withLabel("web-suite-wake-outcomes"));

/** Stable while the Suites snapshot is, so it does not re-derive every timeline row. */
export function useSuiteWakeOutcomes(): ReadonlyMap<string, SuiteWakeOutcome> {
  return useAtomValue(suiteWakeOutcomesAtom);
}
