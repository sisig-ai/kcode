import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type GlobalSkill } from "@kcode/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ConfirmDialogRequest } from "../../components/ui/Dialog";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    skills: [] as GlobalSkill[],
    instructions: { content: "", replaceGlobal: false } as {
      content: string;
      replaceGlobal: boolean;
    },
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    saveInstructions: vi.fn(),
    alert: vi.fn(),
    confirm: vi.fn(),
    inputs: {} as Record<
      string,
      { onChangeText?: (value: string) => void; onEndEditing?: () => void } | undefined
    >,
  },
}));
type MockInputProps = {
  readonly accessibilityLabel?: string;
  readonly value?: string;
  readonly onChangeText?: (value: string) => void;
  readonly onEndEditing?: () => void;
};
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Children,
  TextInput: (props: MockInputProps) => {
    if (props.accessibilityLabel) mocks.inputs[props.accessibilityLabel] = props;
    return <span>{props.value}</span>;
  },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn(), goBack: vi.fn(), isFocused: () => false }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: Children,
  AppTextInput: (props: MockInputProps) => {
    if (props.accessibilityLabel) mocks.inputs[props.accessibilityLabel] = props;
    return <span>{props.value}</span>;
  },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    actions,
    onPressAction,
  }: {
    actions: readonly { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) =>
    actions.map(({ id, title }) => (
      <button key={id} onClick={() => onPressAction({ nativeEvent: { event: id } })}>
        Select {title}
      </button>
    )),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => null,
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    value,
    onValueChange,
  }: {
    accessibilityLabel: string;
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => <button onClick={() => onValueChange(!value)}>{accessibilityLabel}</button>,
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: [{ environmentId: "environment", label: "Environment", serverConfig: null }],
    availableTargets: [{ environmentId: "environment", label: "Environment", serverConfig: null }],
    selectedProjectKey: null,
    projectGroups: [],
  }),
}));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    globalSkillsLive: () => ({ kind: "skills" }),
    agentInstructionsLive: () => ({ kind: "agentInstructions" }),
    createGlobalSkill: { permissionAtom: () => Atom.make(true), run: mocks.create },
    updateGlobalSkill: { permissionAtom: () => Atom.make(true), run: mocks.update },
    deleteGlobalSkill: { permissionAtom: () => Atom.make(true), run: mocks.remove },
    updateAgentInstructions: {
      permissionAtom: () => Atom.make(true),
      run: mocks.saveInstructions,
    },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { kind?: string }) =>
    query.kind === "agentInstructions"
      ? { data: mocks.instructions, error: null }
      : { data: { skills: mocks.skills }, error: null },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { run: (value: unknown) => Promise<unknown> }) => command.run,
}));

import { appAtomRegistry } from "../../state/atom-registry";
import {
  SettingsCustomizationRouteScreen,
  SettingsCustomizationSkillEditorRouteScreen,
} from "./SettingsCustomizationRouteScreen";

let root: Root;
let container: HTMLDivElement;

const skill = (overrides: Partial<GlobalSkill> = {}): GlobalSkill => ({
  slug: "deploy-check",
  name: "Deploy check",
  description: "Checks that a deploy went out",
  content: "Run the deploy checks.",
  enabled: true,
  revision: 3,
  createdAt: "2026-10-22T00:00:00.000Z",
  updatedAt: "2026-10-22T00:00:00.000Z",
  createdByThreadId: null,
  updatedByThreadId: null,
  sourceEnvironmentId: EnvironmentId.make("environment"),
  useCount: 4,
  lastUsedAt: null,
  ...overrides,
});

function render() {
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SettingsCustomizationRouteScreen />
      </RegistryContext.Provider>,
    ),
  );
}

function renderEditor(slug: string | null) {
  const params = { environmentId: EnvironmentId.make("environment"), slug };
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SettingsCustomizationSkillEditorRouteScreen
          route={{ key: "editor", name: "editor", params } as never}
        />
      </RegistryContext.Provider>,
    ),
  );
}

function button(label: string) {
  const element = Array.from(container.querySelectorAll("button")).find(
    (element) => element.textContent === label,
  );
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.alert.mockReset();
  mocks.confirm.mockReset();
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.remove.mockReset();
  mocks.saveInstructions.mockReset();
  mocks.create.mockResolvedValue({ _tag: "Success" });
  mocks.update.mockResolvedValue({ _tag: "Success" });
  mocks.remove.mockResolvedValue({ _tag: "Success" });
  mocks.saveInstructions.mockResolvedValue({ _tag: "Success" });
  mocks.skills = [skill()];
  mocks.instructions = { content: "Answer in plain English.", replaceGlobal: false };
  mocks.inputs = {};
  render();
});
afterEach(() => {
  act(() => root.unmount());
});

describe("customization skills", () => {
  it("lists a skill with its slug, description, and use count", () => {
    expect(container.textContent).toContain("Deploy check");
    expect(container.textContent).toContain("deploy-check");
    expect(container.textContent).toContain("Checks that a deploy went out");
    expect(container.textContent).toContain("Used 4 times");
  });

  it("disables a skill with its current revision", async () => {
    await act(async () => {
      button("Deploy check enabled").click();
    });
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { slug: "deploy-check", enabled: false, expectedRevision: 3 },
    });
  });

  it("confirms before deleting a skill", async () => {
    act(() => button("Select Delete").click());
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.remove).not.toHaveBeenCalled();
    const request = mocks.confirm.mock.calls[0]?.[0] as ConfirmDialogRequest;
    await act(async () => {
      request.onConfirm();
    });
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { slug: "deploy-check", expectedRevision: 3 },
    });
  });

  it("shows a skill that arrives over the live list", () => {
    mocks.skills = [skill(), skill({ slug: "release-notes", name: "Release notes", useCount: 0 })];
    render();
    expect(container.textContent).toContain("Release notes");
    expect(container.textContent).toContain("Used 0 times");
  });

  it("shows an empty state with no skills", () => {
    mocks.skills = [];
    render();
    expect(container.textContent).toContain("No Global Skills yet.");
  });

  it("shows the command failure message", async () => {
    mocks.update.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("Revision changed")),
    });
    await act(async () => {
      button("Deploy check enabled").click();
    });
    expect(mocks.alert).toHaveBeenCalledWith("Could not update skill", "Error: Revision changed");
  });
});

describe("agent instructions", () => {
  it("renders the saved instructions and the replace switch", () => {
    expect(container.textContent).toContain("Answer in plain English.");
    expect(container.textContent).toContain(
      "Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers",
    );
  });

  it("saves edited instructions when editing ends", async () => {
    act(() =>
      mocks.inputs["Agent Instructions"]?.onChangeText?.("Run the tests before you finish."),
    );
    await act(async () => {
      mocks.inputs["Agent Instructions"]?.onEndEditing?.();
    });
    expect(mocks.saveInstructions).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { content: "Run the tests before you finish.", replaceGlobal: false },
    });
  });

  it("saves the replace flag with the current instructions", async () => {
    await act(async () => {
      button("Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers").click();
    });
    expect(mocks.saveInstructions).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { content: "Answer in plain English.", replaceGlobal: true },
    });
  });

  it("shows the command failure message", async () => {
    mocks.saveInstructions.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("Not allowed")),
    });
    await act(async () => {
      button("Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers").click();
    });
    expect(mocks.alert).toHaveBeenCalledWith(
      "Could not save Agent Instructions",
      "Error: Not allowed",
    );
  });
});

describe("skill editor", () => {
  it("derives the slug from the name and creates the skill", async () => {
    renderEditor(null);
    act(() => mocks.inputs.Name?.onChangeText?.("Deploy check"));
    act(() => mocks.inputs.Instructions?.onChangeText?.("Run the deploy checks."));
    await act(async () => {
      button("Create skill").click();
    });
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: {
        slug: "deploy-check",
        name: "Deploy check",
        description: "",
        content: "Run the deploy checks.",
        enabled: true,
      },
    });
  });

  it("saves an edit with the revision the editor opened with", async () => {
    renderEditor("deploy-check");
    await act(async () => {
      button("Save changes").click();
    });
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: {
        slug: "deploy-check",
        name: "Deploy check",
        description: "Checks that a deploy went out",
        content: "Run the deploy checks.",
        enabled: true,
        expectedRevision: 3,
      },
    });
  });

  it("refuses to create a skill without a name", async () => {
    renderEditor(null);
    act(() => mocks.inputs.Instructions?.onChangeText?.("Run the deploy checks."));
    await act(async () => {
      button("Create skill").click();
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith("Incomplete skill", "Add a name.");
  });
});
