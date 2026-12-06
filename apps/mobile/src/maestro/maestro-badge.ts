import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";

/**
 * What the Maestro button should show over its monogram.
 *
 * `blocked` outranks `running`: a pending approval is the thing the user has to
 * come back for, so the badge turns amber-ish even while other agents work.
 */
export type MaestroBadgeKind = "none" | "running" | "blocked";

export interface MaestroBadge {
  readonly kind: MaestroBadgeKind;
  /** Threads currently starting or running (Maestro included). */
  readonly activeCount: number;
  /** Threads waiting on an approval or a user-input answer. */
  readonly blockedCount: number;
}

export interface MaestroBadgeInput {
  readonly maestroThread: EnvironmentThreadShell | null;
  readonly threadShells: ReadonlyArray<EnvironmentThreadShell>;
}

const isActiveShell = (thread: EnvironmentThreadShell): boolean => {
  const status = thread.runtime?.status;
  return (
    status === "running" || status === "starting" || status === "preparing" || status === "queued"
  );
};

const isBlockedShell = (thread: EnvironmentThreadShell): boolean =>
  thread.hasPendingApprovals || thread.hasPendingUserInput;

/**
 * Maestro orchestrates other threads, so its badge reports the whole
 * environment's activity rather than only its own conversation.
 *
 * v1 has no parent/child thread link, so "children" means "any thread running
 * or blocked on this device's environments". TODO(maestro): narrow to spawned
 * children once the server records that relation.
 */
export function deriveMaestroBadge(input: MaestroBadgeInput): MaestroBadge {
  const seen = new Set<string>();
  let activeCount = 0;
  let blockedCount = 0;

  const consider = (thread: EnvironmentThreadShell) => {
    const key = `${thread.environmentId}:${thread.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (isActiveShell(thread)) activeCount += 1;
    if (isBlockedShell(thread)) blockedCount += 1;
  };

  for (const thread of input.threadShells) consider(thread);
  if (input.maestroThread !== null) consider(input.maestroThread);

  return {
    kind: blockedCount > 0 ? "blocked" : activeCount > 0 ? "running" : "none",
    activeCount,
    blockedCount,
  };
}

/** Label drawn on the badge dot: blocked count wins, else the active count. */
export function maestroBadgeLabel(badge: MaestroBadge): string | null {
  if (badge.kind === "blocked") return String(badge.blockedCount);
  if (badge.kind === "running") return String(badge.activeCount);
  return null;
}
