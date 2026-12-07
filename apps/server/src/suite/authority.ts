/**
 * A Suite agent coordinates its Suite and answers its members' questions. Merging, pushing, and
 * approving are the user's, so no Suite agent may do them. The refusal is decided from the tool
 * call alone: nothing a Suite remembers, or was told to do, can widen this.
 */

export type SuiteRefusedAction = "approve" | "merge" | "push";

const verdictOf = (params: unknown): unknown =>
  typeof params === "object" && params !== null && "verdict" in params ? params.verdict : undefined;

/** The action `tool` with `params` would take that a Suite agent may not, or null. */
export const suiteAuthorityRefusal = (tool: string, params: unknown): SuiteRefusedAction | null => {
  switch (tool) {
    case "pull_request_merge":
      // Auto-merge counts as merging: the user decides, even if the host merges later.
      return "merge";
    case "pull_request_create":
      // Opening the PR pushes the branch first.
      return "push";
    case "pull_request_review":
      return verdictOf(params) === "approve" ? "approve" : null;
    default:
      return null;
  }
};

const REFUSAL_MESSAGES: Record<SuiteRefusedAction, string> = {
  approve: "A Suite may not approve a request. Ask the user to do it.",
  merge: "A Suite may not merge. Ask the user to do it.",
  push: "A Suite may not push. Ask the user to do it.",
};

export const suiteAuthorityMessage = (action: SuiteRefusedAction): string =>
  REFUSAL_MESSAGES[action];
