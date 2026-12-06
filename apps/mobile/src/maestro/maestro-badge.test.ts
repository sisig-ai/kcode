import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveMaestroBadge, maestroBadgeLabel } from "./maestro-badge";
import { resolveMaestroEnvironmentId } from "./maestro-environment";

type ShellInput = {
  readonly id: string;
  readonly environmentId?: string;
  readonly runtime?: { readonly status: string } | null;
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
};

// Only the session/approval fields drive the badge.
function shell(input: ShellInput): EnvironmentThreadShell {
  return {
    id: ThreadId.make(input.id),
    environmentId: EnvironmentId.make(input.environmentId ?? "env-local"),
    projectId: "project",
    title: input.id,
    runtime: input.runtime ?? null,
    hasPendingApprovals: input.hasPendingApprovals ?? false,
    hasPendingUserInput: input.hasPendingUserInput ?? false,
  } as unknown as EnvironmentThreadShell;
}

describe("deriveMaestroBadge", () => {
  it("shows nothing when every thread is idle", () => {
    const badge = deriveMaestroBadge({
      maestroThread: shell({ id: "maestro" }),
      threadShells: [shell({ id: "a" }), shell({ id: "b" })],
    });
    expect(badge).toEqual({ kind: "none", activeCount: 0, blockedCount: 0 });
    expect(maestroBadgeLabel(badge)).toBeNull();
  });

  it("counts running and starting threads, including Maestro itself", () => {
    const badge = deriveMaestroBadge({
      maestroThread: shell({ id: "maestro", runtime: { status: "running" } }),
      threadShells: [
        shell({ id: "a", runtime: { status: "starting" } }),
        shell({ id: "b", runtime: { status: "running" } }),
        shell({ id: "c" }),
      ],
    });
    expect(badge).toEqual({ kind: "running", activeCount: 3, blockedCount: 0 });
    expect(maestroBadgeLabel(badge)).toBe("3");
  });

  it("prefers blocked over running so attention wins the badge", () => {
    const badge = deriveMaestroBadge({
      maestroThread: shell({ id: "maestro", runtime: { status: "running" } }),
      threadShells: [
        shell({ id: "child", hasPendingApprovals: true }),
        shell({ id: "question", hasPendingUserInput: true }),
      ],
    });
    expect(badge).toEqual({ kind: "blocked", activeCount: 1, blockedCount: 2 });
    expect(maestroBadgeLabel(badge)).toBe("2");
  });

  it("does not double count the Maestro thread when it is also in the shell list", () => {
    const maestro = shell({ id: "maestro", runtime: { status: "running" } });
    const badge = deriveMaestroBadge({ maestroThread: maestro, threadShells: [maestro] });
    expect(badge.activeCount).toBe(1);
  });

  it("handles a closed panel with no Maestro conversation yet", () => {
    expect(
      deriveMaestroBadge({
        maestroThread: null,
        threadShells: [shell({ id: "a", hasPendingApprovals: true })],
      }),
    ).toEqual({ kind: "blocked", activeCount: 0, blockedCount: 1 });
  });
});

describe("resolveMaestroEnvironmentId", () => {
  const environment = (
    id: string,
    connectionState: "connected" | "connecting" | "offline",
    isEnabled = true,
  ) => ({
    environmentId: EnvironmentId.make(id),
    isEnabled,
    connectionState,
  });

  it("uses the environment of the thread the button floats over", () => {
    expect(
      resolveMaestroEnvironmentId({
        requested: EnvironmentId.make("env-work"),
        environments: [environment("env-home", "connected"), environment("env-work", "offline")],
      }),
    ).toBe("env-work");
  });

  it("falls back to a connected environment when the hint is unknown", () => {
    expect(
      resolveMaestroEnvironmentId({
        requested: EnvironmentId.make("env-removed"),
        environments: [environment("env-home", "offline"), environment("env-work", "connected")],
      }),
    ).toBe("env-work");
  });

  it("skips disabled environments", () => {
    expect(
      resolveMaestroEnvironmentId({
        requested: null,
        environments: [
          environment("env-home", "connected", false),
          environment("env-work", "connecting"),
        ],
      }),
    ).toBe("env-work");
  });

  it("returns null when nothing is connected", () => {
    expect(resolveMaestroEnvironmentId({ requested: null, environments: [] })).toBeNull();
  });
});
