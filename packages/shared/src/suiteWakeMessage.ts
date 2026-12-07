/**
 * The id the Suite sweep gives the message it wakes a Suite agent with. The run that message starts
 * carries it as `userMessageId`, which is how the projection knows the turn was a background check.
 */

export const SUITE_WAKE_MESSAGE_ID_PREFIX = "message:suite-wake:";

export const isSuiteWakeMessageId = (id: string): boolean =>
  id.startsWith(SUITE_WAKE_MESSAGE_ID_PREFIX);
