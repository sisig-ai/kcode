import "~/index.css";

import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const environmentId = EnvironmentId.make("environment-suites");
const suiteId = SuiteId.make("suite-beta");
const COORDINATOR_THREAD_ID = "suite-coordinator";
const backgroundInstanceId = ProviderInstanceId.make("codex");

const state = vi.hoisted(() => ({
  updateSuite: vi.fn(),
}));

// The provider catalog belongs to the picker's own tests; this file only needs a model to show.
const catalog = {
  entries: deriveProviderInstanceEntries([
    {
      instanceId: backgroundInstanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ]),
  modelOptionsByInstance: new Map([
    [backgroundInstanceId, [{ slug: "gpt-background", name: "GPT Background" }]],
  ]),
  defaultSelection: { instanceId: backgroundInstanceId, model: "gpt-background" },
};

vi.mock(import("../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    suiteCommands: {
      updateSuite: { permissionAtom: () => allowed },
    } as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async () => {
  const { suiteCommands } = await import("../../state/suites");
  return {
    useAtomCommand: ((command: unknown) => {
      if (command === suiteCommands.updateSuite) return state.updateSuite;
      // The model picker refreshes providers on open; this file never opens it.
      return async () => undefined;
    }) as never,
  };
});

vi.mock(import("../maestro/useMaestroProviderCatalog"), () => ({
  useMaestroProviderCatalog: (() => catalog) as never,
}));

import { SuiteHeader } from "./SuiteHeader";

const AUTONOMY = {
  enabled: true,
  paused: false,
  dailyLimit: 12,
  quietHours: null,
  backgroundModelSelection: null,
  turnsToday: 3,
};

function makeSuite(overrides: Partial<ScopedSuite> = {}): ScopedSuite {
  return {
    id: suiteId,
    title: "Ship the beta",
    slug: "ship-the-beta",
    goal: "Ship the Suites beta to the desktop app",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make(COORDINATOR_THREAD_ID),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    members: [],
    artifacts: [],
    memoryCount: 0,
    commitments: [],
    autonomy: AUTONOMY,
    authority: "conservative",
    attention: { notifyApprovals: true, notifyFailures: true },
    activity: [],
    needsYou: [],
    environmentId,
    ...overrides,
  };
}

async function mountHeader(overrides: Partial<ScopedSuite> = {}) {
  vi.clearAllMocks();
  const suite = makeSuite(overrides);
  state.updateSuite.mockImplementation(async ({ input }) =>
    AsyncResult.success({ ...suite, ...input }),
  );
  const container = document.createElement("div");
  container.style.width = "1400px";
  container.style.height = "900px";
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SuiteHeader
        environmentId={environmentId}
        suite={suite}
        detailsOpen={null}
        onToggleDetails={() => {}}
      />
    </RegistryContext.Provider>,
    { container },
  );
}

it("shows how much background work this Suite has left today", async () => {
  await using screen = await mountHeader();

  const status = screen.container.querySelector("[data-suite-autonomy-status]");
  expect(status?.textContent).toContain("Background: on");
  expect(status?.textContent).toContain("3 of 12");
  const autonomyButton = screen.getByRole("button", { name: "Autonomy" }).element();
  const autonomyStatusId = autonomyButton.getAttribute("aria-describedby");
  expect(autonomyStatusId).toBeTruthy();
  expect(autonomyButton.ownerDocument.getElementById(autonomyStatusId!)?.textContent).toContain(
    "Background: on",
  );
  await userEvent.click(screen.getByRole("button", { name: "Suite actions" }));
  await expect.element(page.getByRole("menuitem", { name: "Pause background work" })).toBeVisible();
});

it("pauses background work from the autonomy dialog", async () => {
  await using _screen = await mountHeader();

  await userEvent.click(page.getByRole("button", { name: "Autonomy" }));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await userEvent.click(page.getByRole("switch", { name: "Paused" }));

  expect(state.updateSuite).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, autonomy: { paused: true } },
  });
});

it("changes the background turn budget one step at a time", async () => {
  await using _screen = await mountHeader();

  await userEvent.click(page.getByRole("button", { name: "Autonomy" }));
  await userEvent.click(page.getByRole("button", { name: "Increase background turns per day" }));

  expect(state.updateSuite).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, autonomy: { dailyLimit: 13 } },
  });
});

it("starts quiet hours at 22:00 to 07:00 in this client's time zone", async () => {
  await using _screen = await mountHeader();

  await userEvent.click(page.getByRole("button", { name: "Autonomy" }));
  await userEvent.click(page.getByRole("switch", { name: "Quiet hours" }));

  expect(state.updateSuite).toHaveBeenCalledWith({
    environmentId,
    input: {
      suiteId,
      autonomy: {
        quietHours: {
          start: "22:00",
          end: "07:00",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      },
    },
  });
});

it("says what the Suite may and may never do on its own", async () => {
  await using _screen = await mountHeader();

  await userEvent.click(page.getByRole("button", { name: "Autonomy" }));

  const allowed = page.getByText("Launch threads", { exact: true });
  await expect.element(allowed).toBeVisible();
  expect(allowed.element().closest("[data-suite-authority]")).toHaveAttribute(
    "data-suite-authority",
    "allowed",
  );
  const never = page.getByText("Merge", { exact: true });
  await expect.element(never).toBeVisible();
  expect(never.element().closest("[data-suite-authority]")).toHaveAttribute(
    "data-suite-authority",
    "never",
  );
  await expect
    .element(page.getByText("Never in a background check", { exact: true }))
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "The server enforces this for background checks. Memory cannot change it. When you ask in the Suite chat, the Suite can merge or push for you.",
      ),
    )
    .toBeVisible();
});
