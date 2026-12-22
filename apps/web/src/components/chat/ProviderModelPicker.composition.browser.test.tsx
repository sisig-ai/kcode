import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
} from "@kcode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@kcode/contracts/settings";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function providerFixture(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: ProviderDriverKind.make(input.driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          providerFixture({ instanceId, driver: "codex", models: [] }),
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const opencodeInstanceId = ProviderInstanceId.make("opencode");
const groupedEntries = deriveProviderInstanceEntries([
  providerFixture({
    instanceId: claudeInstanceId,
    driver: "claudeAgent",
    models: [
      { slug: "claude-opus", name: "Claude Opus" },
      { slug: "claude-fable-5-2", name: "Claude Fable 5.2" },
    ],
  }),
  providerFixture({
    instanceId: opencodeInstanceId,
    driver: "opencode",
    models: [{ slug: "opencode/claude-fable-5-2", name: "Claude Fable 5.2" }],
  }),
]);

const groupedOptions = new Map([
  [
    claudeInstanceId,
    [
      { slug: "claude-opus", name: "Claude Opus" },
      { slug: "claude-fable-5-2", name: "Claude Fable 5.2" },
    ],
  ],
  [opencodeInstanceId, [{ slug: "opencode/claude-fable-5-2", name: "Claude Fable 5.2" }]],
]);

function GroupedPicker({ groupByProvider = false }: { readonly groupByProvider?: boolean }) {
  const [selection, setSelection] = useState({
    instanceId: claudeInstanceId,
    model: "claude-opus",
  });
  return (
    <>
      <output aria-label="Selected model">{`${selection.instanceId}:${selection.model}`}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={claudeInstanceId}
        model={selection.model}
        lockedProvider={null}
        instanceEntries={groupedEntries}
        modelOptionsByInstance={groupedOptions}
        triggerAriaLabel="Choose model"
        {...(groupByProvider ? { groupByProvider: true } : {})}
        onInstanceModelChange={(instanceId, model) => setSelection({ instanceId, model })}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("groups cross-provider search results by provider when groupByProvider is set", async () => {
  await using screen = await render(<GroupedPicker groupByProvider />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Fable 5.2");
  const claudeRow = page.getByRole("option", { name: /Claude Fable 5\.2, Claude/ });
  const opencodeRow = page.getByRole("option", { name: /Claude Fable 5\.2, OpenCode/ });
  await expect.element(claudeRow).toBeVisible();
  await expect.element(opencodeRow).toBeVisible();

  const claudeHeader = document.querySelector<HTMLElement>(
    '[data-model-picker-provider-header="claudeAgent"]',
  );
  const opencodeHeader = document.querySelector<HTMLElement>(
    '[data-model-picker-provider-header="opencode"]',
  );
  expect(claudeHeader?.textContent).toContain("Claude");
  expect(opencodeHeader?.textContent).toContain("OpenCode");
  expect(
    claudeHeader!.compareDocumentPosition(claudeRow.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    claudeRow.element().compareDocumentPosition(opencodeHeader!) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    opencodeHeader!.compareDocumentPosition(opencodeRow.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();

  await userEvent.click(claudeRow);
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("claudeAgent:claude-fable-5-2");
});

it("keeps cross-provider search results ungrouped without groupByProvider", async () => {
  await using _screen = await render(<GroupedPicker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  await page.getByPlaceholder("Search models...").fill("Fable 5.2");
  await expect
    .element(page.getByRole("option", { name: /Claude Fable 5\.2, Claude/ }))
    .toBeVisible();
  expect(document.querySelectorAll("[data-model-picker-provider-header]")).toHaveLength(0);
});

it("shows provider headers above each favorite when groupByProvider is set", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [
      { provider: claudeInstanceId, model: "claude-opus" },
      { provider: opencodeInstanceId, model: "opencode/claude-fable-5-2" },
    ],
  });
  await using _screen = await render(<GroupedPicker groupByProvider />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const claudeRow = page.getByRole("option", { name: /Claude Opus, Claude/ });
  const opencodeRow = page.getByRole("option", { name: /Claude Fable 5\.2, OpenCode/ });
  await expect.element(claudeRow).toBeVisible();
  await expect.element(opencodeRow).toBeVisible();

  const claudeHeader = document.querySelector<HTMLElement>(
    '[data-model-picker-provider-header="claudeAgent"]',
  );
  const opencodeHeader = document.querySelector<HTMLElement>(
    '[data-model-picker-provider-header="opencode"]',
  );
  expect(claudeHeader?.textContent).toContain("Claude");
  expect(opencodeHeader?.textContent).toContain("OpenCode");
  expect(
    claudeHeader!.compareDocumentPosition(claudeRow.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    claudeRow.element().compareDocumentPosition(opencodeHeader!) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    opencodeHeader!.compareDocumentPosition(opencodeRow.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Choose model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});
