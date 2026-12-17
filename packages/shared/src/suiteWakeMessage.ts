/**
 * The id the Suite sweep gives the message it wakes a Suite agent with. The run that message starts
 * carries it as `userMessageId`, which is how the projection knows the turn was a background check.
 */

export const SUITE_WAKE_MESSAGE_ID_PREFIX = "message:suite-wake:";

/**
 * The id a Kanban nudge gives the visible user message it sends to the Suite coordinator. The
 * prefix stays distinct from a sweep wake and keeps a nudge from counting as a typed user turn.
 */
export const SUITE_NUDGE_MESSAGE_ID_PREFIX = "message:suite-nudge:";

export const isSuiteWakeMessageId = (id: string): boolean =>
  id.startsWith(SUITE_WAKE_MESSAGE_ID_PREFIX);
