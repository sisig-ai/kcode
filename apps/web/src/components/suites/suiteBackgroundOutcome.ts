import type { SuiteBackgroundOutcome } from "@kcode/contracts";
import { msg, type Msg } from "gt-react";

/** A recorded outcome, or the state of a check the server has not recorded yet. */
export type SuiteBackgroundOutcomeLabel = SuiteBackgroundOutcome | "running";

export const BACKGROUND_OUTCOME_LABELS: Record<SuiteBackgroundOutcomeLabel, string | Msg> = {
  nothing: msg("Nothing to do"),
  acted: msg("Acted"),
  needs_user: msg({ context: "background check outcome" })`Needs you`,
  running: msg("Running"),
};
