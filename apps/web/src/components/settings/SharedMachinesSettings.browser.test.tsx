import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type ClientConnectionSummary } from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { SharedMachinesSection } from "./SharedMachinesSettings";

const sharedConnection: ClientConnectionSummary = {
  environmentId: EnvironmentId.make("shared-box"),
  label: "Shared box",
  source: "shared",
  expiresAt: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
  urls: ["https://shared-box.ts.net", "http://192.168.1.20:3773"],
};
const linkConnection: ClientConnectionSummary = {
  environmentId: EnvironmentId.make("linked-box"),
  label: "Linked box",
  source: "link",
  expiresAt: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
};

function renderSection(
  overrides: {
    readonly connections?: ReadonlyArray<ClientConnectionSummary>;
    readonly isPending?: boolean;
    readonly error?: string | null;
    readonly canWrite?: boolean;
    readonly onStop?: (connection: ClientConnectionSummary) => Promise<void> | void;
  } = {},
) {
  const onStop = overrides.onStop ?? vi.fn();
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SharedMachinesSection
        connections={overrides.connections ?? [sharedConnection]}
        isPending={overrides.isPending ?? false}
        error={overrides.error ?? null}
        canWrite={overrides.canWrite ?? true}
        onStop={onStop}
      />
    </RegistryContext.Provider>,
  );
}

describe("SharedMachinesSection", () => {
  it("lists shared machines and leaves linked environments out", async () => {
    await using screen = await renderSection({
      connections: [sharedConnection, linkConnection],
    });

    await expect.element(screen.getByText("Shared machines")).toBeVisible();
    await expect.element(screen.getByText("Shared box")).toBeVisible();
    await expect.element(screen.getByText("https://shared-box.ts.net")).toBeVisible();
    await expect.element(screen.getByText("1 more address")).toBeVisible();
    await expect.element(screen.getByText(/^Expires in /)).toBeVisible();
    await expect.element(screen.getByText("Linked box")).not.toBeInTheDocument();
  });

  it("shows the empty state when only links exist", async () => {
    await using screen = await renderSection({ connections: [linkConnection] });

    await expect.element(screen.getByText("No shared machines")).toBeVisible();
    await expect.element(screen.getByText("Linked box")).not.toBeInTheDocument();
  });

  it("stops sharing the chosen machine and disables it while pending", async () => {
    let resolveStop: () => void = () => {};
    const onStop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );
    await using screen = await renderSection({ onStop });

    await screen.getByRole("button", { name: "Stop sharing" }).click();

    await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce());
    expect(onStop).toHaveBeenCalledWith(sharedConnection);
    await expect.element(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled();
    await act(async () => {
      resolveStop();
    });
    await expect.element(screen.getByRole("button", { name: "Stop sharing" })).toBeEnabled();
  });

  it("re-enables stopping when the stop handler throws", async () => {
    const onStop = vi.fn(() => {
      throw new Error("stop failed");
    });
    await using screen = await renderSection({ onStop });

    await screen.getByRole("button", { name: "Stop sharing" }).click();

    await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce());
    await expect.element(screen.getByRole("button", { name: "Stop sharing" })).toBeEnabled();
  });

  it("does not render without access:write", async () => {
    await using screen = await renderSection({ canWrite: false });

    await expect.element(screen.getByText("Shared machines")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Shared box")).not.toBeInTheDocument();
  });

  it("surfaces a list failure", async () => {
    await using screen = await renderSection({
      connections: [],
      error: "This connection requires access:write.",
    });

    await expect.element(screen.getByText("Could not load shared machines")).toBeVisible();
    await expect.element(screen.getByText("This connection requires access:write.")).toBeVisible();
  });
});
