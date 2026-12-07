import { MAESTRO_PROJECT_ID, SUITES_PROJECT_ID } from "@kcode/contracts";

/**
 * The author name a Suite agent's chat shows: the thread title, which is the Suite's title, so
 * the chat never calls its Suite agent Maestro. Null keeps the chat chrome's own default.
 */
export function suiteAgentChatName(
  thread: { readonly projectId: string; readonly title: string } | null | undefined,
): string | null {
  if (thread === null || thread === undefined || thread.projectId !== SUITES_PROJECT_ID) {
    return null;
  }
  const title = thread.title.trim();
  return title === "" ? null : title;
}

/** Coordinator chats fold their traces unless the matching client setting asks to show them. */
export function coordinatorCompactTraces(
  projectId: string | null | undefined,
  settings: { readonly showMaestroTraces: boolean; readonly showSuiteTraces: boolean },
): boolean {
  if (projectId === MAESTRO_PROJECT_ID) return !settings.showMaestroTraces;
  if (projectId === SUITES_PROJECT_ID) return !settings.showSuiteTraces;
  return false;
}
