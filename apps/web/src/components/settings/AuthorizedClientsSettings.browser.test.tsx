import {
  AuthStandardClientScopes,
  EnvironmentId,
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@kcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AuthorizedClientsHeaderAction } from "./AuthorizedClientsSettings";
import { McpApiTokensSettings } from "./McpApiTokensSettings";

const localId = EnvironmentId.make("local");
const serviceId = EnvironmentId.make("service");

const state = vi.hoisted(() => ({
  primaryEnvironmentId: null as string | null,
  policies: new Map<string, unknown>(),
  createPairingCredential: vi.fn(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => state.primaryEnvironmentId) as never,
  useEnvironmentHttpBaseUrl: (() => "http://127.0.0.1:4096/") as never,
}));
vi.mock(import("../../state/mcpApiTokens"), async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mcpApiTokenEnvironment: {
      list: () => Atom.make(AsyncResult.success({ tokens: [] })),
      create: { permissionAtom: () => Atom.make(true) },
      revoke: { permissionAtom: () => Atom.make(true) },
    },
  } as never;
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map(
      [...state.policies].map(([environmentId, managedPolicy]) => [
        environmentId,
        { managedPolicy },
      ]),
    )) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.createPairingCredential) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (() => true) as never,
}));

const remoteClientsOff: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: { clients: ["desktop"] },
};

function setup(policies: ReadonlyArray<readonly [EnvironmentId, ManagedPolicySummary]>) {
  state.primaryEnvironmentId = localId;
  state.policies = new Map(policies);
}

const renderHeader = (environmentId: EnvironmentId) =>
  render(
    <AuthorizedClientsHeaderAction
      environmentId={environmentId}
      onPairingLinkCreated={() => {}}
      clientSessions={null}
      isRevokingOtherClients={false}
      onRevokeOtherClients={() => {}}
      delegatableScopes={[]}
    />,
  );

describe("AuthorizedClientsHeaderAction", () => {
  const denial = managedCapabilityDenial(remoteClientsOff, "remoteClients")!;

  it("follows the selected service's policy, not the primary's", async () => {
    setup([[serviceId, remoteClientsOff]]);
    await using screen = await renderHeader(serviceId);

    await expect.element(screen.getByRole("group", { name: denial })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Create link" })).toBeDisabled();
  });

  it("creates the link when Enter is pressed in the client label field", async () => {
    setup([]);
    state.createPairingCredential.mockReset();
    state.createPairingCredential.mockReturnValue(new Promise(() => {}));
    await using screen = await render(
      <AuthorizedClientsHeaderAction
        environmentId={localId}
        onPairingLinkCreated={() => {}}
        clientSessions={null}
        isRevokingOtherClients={false}
        onRevokeOtherClients={() => {}}
        delegatableScopes={[...AuthStandardClientScopes]}
      />,
    );
    await screen.getByRole("button", { name: "Create link" }).click();
    const label = screen.getByPlaceholder("e.g. Living room iPad");
    await expect.element(label).toHaveFocus();
    await userEvent.keyboard("iPad{Enter}");

    await vi.waitFor(() => expect(state.createPairingCredential).toHaveBeenCalledTimes(1));
    expect(state.createPairingCredential).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ label: "iPad" }) }),
    );
  });

  it("shows a new API token secret once, with the endpoint and a copyable snippet", async () => {
    setup([]);
    state.createPairingCredential.mockReset();
    state.createPairingCredential.mockResolvedValue({
      _tag: "Success",
      value: {
        token: {
          id: "00000000-0000-4000-8000-000000000001",
          label: "CI",
          authority: "delegated",
          prefix: "kcode_mcp_ab",
          createdAt: "2026-01-01T00:00:00.000Z",
          expiresAt: null,
          lastUsedAt: null,
        },
        secret: "kcode_mcp_secret_value",
      },
    });
    await using screen = await render(<McpApiTokensSettings environmentId={localId} />);

    await screen.getByRole("button", { name: "Create token" }).click();
    await userEvent.type(screen.getByRole("textbox", { name: "Label" }), "CI");
    await page.getByRole("dialog").getByRole("button", { name: "Create token" }).click();

    await expect.element(page.getByText("Copy your token")).toBeVisible();
    await expect.element(page.getByText("This secret will not be shown again.")).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Secret" }))
      .toHaveValue("kcode_mcp_secret_value");
    expect(state.createPairingCredential).toHaveBeenCalledWith({
      environmentId: localId,
      input: { label: "CI", authority: "delegated" },
    });
  });
});
