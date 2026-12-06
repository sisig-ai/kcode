import type { EnvironmentId, ProjectId, ScopedThreadRef, ThreadId } from "@kcode/contracts";
import { Atom } from "effect/unstable/reactivity";

import { appAtomRegistry } from "../state/atom-registry";

/**
 * A Maestro conversation: a normal thread inside the reserved Maestro project.
 *
 * Mobile mirrors the server's `orchestration.ensureMaestro` result here so the
 * sheet can reopen the same conversation (and the "new conversation" action can
 * point at a fresh thread) without another round trip.
 */
export interface MaestroConversation {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}

const EMPTY_CONVERSATIONS: Record<string, MaestroConversation> = {};

/**
 * Per-environment anchor for the open Maestro conversation. In-memory only:
 * `ensureMaestro` is idempotent, so a cold start recovers the latest
 * conversation from the environment itself. Persisting this would risk pinning
 * a conversation the user archived on another client.
 *
 * TODO(maestro): move to the preferences store once Maestro panel state
 * (detent, last conversation) is worth syncing separately from the server.
 */
export const maestroConversationsAtom = Atom.make(EMPTY_CONVERSATIONS).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:maestro:conversations"),
);

/**
 * True while the Maestro sheet route is on screen. The FAB lives beside the
 * navigator (outside the sheet), so it has to hide itself explicitly or it
 * would float over its own sheet.
 */
export const maestroSheetVisibleAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:maestro:sheet-visible"),
);

export function setMaestroSheetVisible(visible: boolean): void {
  if (appAtomRegistry.get(maestroSheetVisibleAtom) === visible) return;
  appAtomRegistry.set(maestroSheetVisibleAtom, visible);
}

export function setMaestroConversation(conversation: MaestroConversation): void {
  const current = appAtomRegistry.get(maestroConversationsAtom);
  const existing = current[conversation.environmentId];
  if (
    existing?.threadId === conversation.threadId &&
    existing.projectId === conversation.projectId
  ) {
    return;
  }
  appAtomRegistry.set(maestroConversationsAtom, {
    ...current,
    [conversation.environmentId]: conversation,
  });
}

/** Selection-compatible ref for a conversation (extra projectId is ignored). */
export function maestroConversationRef(
  conversation: MaestroConversation | null,
): ScopedThreadRef | null {
  return conversation === null
    ? null
    : { environmentId: conversation.environmentId, threadId: conversation.threadId };
}
