import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { mSource } from "gt-react";
import {
  agentControlledBrowserCloseConfirmation,
  shouldRefocusComposerOnWindowFocus,
} from "./ChatView.logic";

it("keeps keyboard focus on a sidebar row on window return, but not a clicked row", async () => {
  const list = document.createElement("ul");
  const row = (name: string) => {
    const element = document.createElement("div");
    element.setAttribute("role", "button");
    element.tabIndex = 0;
    element.dataset.sidebarRow = name;
    element.textContent = name;
    list.append(element);
    return element;
  };
  const clicked = row("Clicked thread");
  const tabbed = row("Tabbed thread");
  document.body.append(list);
  using _list = { [Symbol.dispose]: () => list.remove() };

  await userEvent.click(clicked);
  expect(document.activeElement).toBe(clicked);
  expect(shouldRefocusComposerOnWindowFocus(document.activeElement, document.getSelection())).toBe(
    true,
  );

  await userEvent.tab();
  expect(document.activeElement).toBe(tabbed);
  expect(shouldRefocusComposerOnWindowFocus(document.activeElement, document.getSelection())).toBe(
    false,
  );
});

it("confirms closing a server browser tab owned by an agent", () => {
  const surfaces = [{ id: "browser:tab-1", kind: "preview", resourceId: "tab-1" } as const];
  expect(
    agentControlledBrowserCloseConfirmation(surfaces, {}, mSource, {
      "tab-1": { automationOwner: "agent-session" },
    }),
  ).toContain("Close browser while the agent is using it?");
  expect(
    agentControlledBrowserCloseConfirmation(surfaces, {}, mSource, { "tab-1": {} }),
  ).toBeNull();
});
