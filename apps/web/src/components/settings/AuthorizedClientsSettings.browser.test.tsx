import { RegistryContext } from "@effect/atom-react";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  formatPermanentPairingCode,
  managedCapabilityDenial,
  type AdvertisedEndpoint,
  type ManagedPolicySummary,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { AuthorizedClientsHeaderAction, PairingClientsList } from "./AuthorizedClientsSettings";
import { MASKED_PERMANENT_PAIRING_CODE } from "./ConnectionsSettings.logic";
import { McpApiTokensSettings } from "./McpApiTokensSettings";
import { PermanentPairingCodeSettings } from "./PermanentPairingCodeSettings";

const localId = EnvironmentId.make("local");
const serviceId = EnvironmentId.make("service");

const state = vi.hoisted(() => {
  const hoisted = {
    primaryEnvironmentId: null as string | null,
    policiesAtom: null as unknown,
    createPairingCredential: vi.fn(),
    rotatePermanentPairingCode: vi.fn(),
    revealPermanentPairingCode: vi.fn(),
    revokePermanentPairingCode: vi.fn(),
    permanentStatusData: null as unknown,
    permanentQueryView: () => ({
      data: hoisted.permanentStatusData,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
      dataUpdatedAt: 0,
      refresh: () => {},
    }),
  };
  return hoisted;
});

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
vi.mock(import("../../state/server"), async (original) => {
  const [actual, { Atom }] = await Promise.all([original(), import("effect/reactivity")]);
  const policiesAtom = Atom.make<ReadonlyMap<string, ManagedPolicySummary>>(new Map());
  state.policiesAtom = policiesAtom;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: Atom.family((environmentId: EnvironmentId) =>
        Atom.make((get) => {
          const managedPolicy = get(policiesAtom).get(environmentId);
          return managedPolicy === undefined ? undefined : { managedPolicy };
        }),
      ) as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label?: string }) => {
    const label = command.label ?? "";
    if (label.includes("auth-rotate-permanent-pairing-code")) {
      return state.rotatePermanentPairingCode;
    }
    if (label.includes("auth-reveal-permanent-pairing-code")) {
      return state.revealPermanentPairingCode;
    }
    if (label.includes("auth-revoke-permanent-pairing-code")) {
      return state.revokePermanentPairingCode;
    }
    return state.createPairingCredential;
  }) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => state.permanentQueryView()) as never,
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
  appAtomRegistry.set(
    state.policiesAtom as Atom.Writable<ReadonlyMap<string, ManagedPolicySummary>>,
    new Map(policies),
  );
}

const renderHeader = (environmentId: EnvironmentId) =>
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <AuthorizedClientsHeaderAction
        environmentId={environmentId}
        onPairingLinkCreated={() => {}}
        clientSessions={null}
        isRevokingOtherClients={false}
        onRevokeOtherClients={() => {}}
        delegatableScopes={[]}
      />
    </RegistryContext.Provider>,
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
      <RegistryContext.Provider value={appAtomRegistry}>
        <AuthorizedClientsHeaderAction
          environmentId={localId}
          onPairingLinkCreated={() => {}}
          clientSessions={null}
          isRevokingOtherClients={false}
          onRevokeOtherClients={() => {}}
          delegatableScopes={[...AuthStandardClientScopes]}
        />
      </RegistryContext.Provider>,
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

const FIRST_PERMANENT_CODE = {
  id: "permanent-1",
  credential: `KCP${"2".repeat(32)}`,
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
};
const SECOND_PERMANENT_CODE = {
  id: "permanent-2",
  credential: `KCP${"3".repeat(32)}`,
  createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
};

function setupPermanent(initialOn: boolean) {
  let current: typeof FIRST_PERMANENT_CODE | null = initialOn ? FIRST_PERMANENT_CODE : null;
  const issued = initialOn
    ? [SECOND_PERMANENT_CODE]
    : [FIRST_PERMANENT_CODE, SECOND_PERMANENT_CODE];
  state.permanentStatusData = current
    ? { code: { id: current.id, createdAt: current.createdAt } }
    : { code: null };
  state.rotatePermanentPairingCode.mockReset();
  state.rotatePermanentPairingCode.mockImplementation(async () => {
    current = issued.shift() ?? SECOND_PERMANENT_CODE;
    state.permanentStatusData = {
      code: { id: current.id, createdAt: current.createdAt },
    };
    return { _tag: "Success", value: current };
  });
  state.revealPermanentPairingCode.mockReset();
  state.revealPermanentPairingCode.mockImplementation(async () => ({
    _tag: "Success",
    value: {
      code: current === null ? null : { id: current.id, credential: current.credential },
    },
  }));
  state.revokePermanentPairingCode.mockReset();
  state.revokePermanentPairingCode.mockImplementation(async () => {
    current = null;
    state.permanentStatusData = { code: null };
    return { _tag: "Success", value: { revoked: true } };
  });
}

const permanentElement = (
  canWrite: boolean,
  options: {
    readonly canManage?: boolean;
    readonly endpointUrl?: string | null;
    readonly endpoints?: ReadonlyArray<AdvertisedEndpoint>;
  } = {},
) => (
  <PermanentPairingCodeSettings
    environmentId={localId}
    canRead
    canWrite={canWrite}
    canManage={options.canManage ?? true}
    servedByEnvironment={false}
    endpointUrl={
      options.endpointUrl === undefined ? "http://192.168.1.42:3773" : options.endpointUrl
    }
    endpoints={options.endpoints ?? []}
    defaultEndpointKey={null}
  />
);

const renderPermanent = (
  canWrite: boolean,
  options: {
    readonly canManage?: boolean;
    readonly endpointUrl?: string | null;
    readonly endpoints?: ReadonlyArray<AdvertisedEndpoint>;
  } = {},
) => render(permanentElement(canWrite, options));

describe("PermanentPairingCodeSettings", () => {
  it("turns on masked, reveals, rotates, and revokes", async () => {
    setup([]);
    setupPermanent(false);
    await using screen = await renderPermanent(true);

    await expect.element(screen.getByText("Off")).toBeVisible();
    await screen.getByRole("button", { name: "Turn on" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();

    const firstCode = formatPermanentPairingCode(FIRST_PERMANENT_CODE.credential);
    await expect.element(screen.getByText(firstCode)).toBeVisible();
    await expect.element(screen.getByText(MASKED_PERMANENT_PAIRING_CODE)).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("img", { name: "Pairing link. Scan to open on another device" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy link" })).toBeVisible();

    await screen.getByRole("button", { name: "Hide" }).click();
    await expect.element(screen.getByText(MASKED_PERMANENT_PAIRING_CODE)).toBeVisible();
    await expect.element(screen.getByText(firstCode)).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Reveal" }).click();
    await expect.element(screen.getByText(firstCode)).toBeVisible();

    await screen.getByRole("button", { name: "Rotate" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Rotate" }).click();
    const secondCode = formatPermanentPairingCode(SECOND_PERMANENT_CODE.credential);
    await expect.element(screen.getByText(secondCode)).toBeVisible();
    await expect.element(screen.getByText(firstCode)).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Revoke" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
    await expect.element(screen.getByText("Off")).toBeVisible();
    await expect.element(screen.getByText(secondCode)).not.toBeInTheDocument();
    await expect.element(screen.getByText(MASKED_PERMANENT_PAIRING_CODE)).not.toBeInTheDocument();
  });

  it("shows a read-only session the status only, with no Reveal", async () => {
    setup([]);
    setupPermanent(true);
    await using screen = await renderPermanent(false);

    await expect.element(screen.getByText(MASKED_PERMANENT_PAIRING_CODE)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Reveal" })).not.toBeInTheDocument();
  });

  it("shows a write session without every scope only the status and Revoke", async () => {
    setup([]);
    setupPermanent(true);
    await using screen = await renderPermanent(true, { canManage: false });

    await expect.element(screen.getByText(MASKED_PERMANENT_PAIRING_CODE)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Revoke" })).toBeVisible();
    for (const name of ["Reveal", "Copy code", "Copy link", "Rotate"]) {
      await expect.element(screen.getByRole("button", { name })).not.toBeInTheDocument();
    }
  });

  it("masks a code replaced elsewhere and reveals again on Copy code", async () => {
    setup([]);
    setupPermanent(false);
    await using screen = await renderPermanent(true);

    await screen.getByRole("button", { name: "Turn on" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
    const firstCode = formatPermanentPairingCode(FIRST_PERMANENT_CODE.credential);
    await expect.element(screen.getByText(firstCode)).toBeVisible();

    state.revealPermanentPairingCode.mockClear();
    state.permanentStatusData = {
      code: { id: SECOND_PERMANENT_CODE.id, createdAt: SECOND_PERMANENT_CODE.createdAt },
    };
    await screen.rerender(permanentElement(true));

    await expect.element(screen.getByText(MASKED_PERMANENT_PAIRING_CODE)).toBeVisible();
    await expect.element(screen.getByText(firstCode)).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Copy code" }).click();
    await vi.waitFor(() => expect(state.revealPermanentPairingCode).toHaveBeenCalledTimes(1));
  });

  it("offers no link or QR when only an https endpoint is advertised", async () => {
    setup([]);
    setupPermanent(true);
    await using screen = await renderPermanent(true, {
      endpointUrl: "https://box.tailnet.ts.net",
    });

    await screen.getByRole("button", { name: "Reveal" }).click();
    await expect
      .element(screen.getByText(formatPermanentPairingCode(FIRST_PERMANENT_CODE.credential)))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("img", { name: "Pairing link. Scan to open on another device" }))
      .not.toBeInTheDocument();
    await expect
      .element(
        screen.getByText(
          "No local network or Tailnet address is advertised, so there is no link or QR. Enter the code on the device instead.",
        ),
      )
      .toBeVisible();
  });

  it("renders nothing for a server without the permanent code route", async () => {
    setup([]);
    setupPermanent(false);
    state.permanentStatusData = { code: null, unsupported: true };
    await using screen = await renderPermanent(true);

    await expect.element(screen.getByText("Permanent pairing code")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });
});

describe("PairingClientsList", () => {
  const pairingLink = {
    id: "link-1",
    scopes: [...AuthStandardClientScopes],
    subject: "subject",
    createdAt: "2026-01-01T00:00:00.000Z",
    // Far enough out that the row never expires mid-test.
    expiresAt: "2999-01-01T00:00:00.000Z",
  };

  const list = (options: { endpointUrl: string | null; shareOpen: boolean }) => (
    <PairingClientsList
      servedByEnvironment={false}
      endpointUrl={options.endpointUrl}
      endpoints={[]}
      defaultEndpointKey={null}
      isLoading={false}
      pairingLinks={[pairingLink]}
      createdPairingCredentials={new Map([[pairingLink.id, "PAIRCODE"]])}
      sharedPairingLinkId={options.shareOpen ? pairingLink.id : null}
      clientSessions={[]}
      revokingPairingLinkId={null}
      revokingClientSessionId={null}
      onRevokePairingLink={() => {}}
      onRevokeClientSession={() => {}}
      canRevoke
    />
  );
  const renderList = (options: { endpointUrl: string | null; shareOpen: boolean }) =>
    render(list(options));

  it("confirms a copied pairing code on the button", async () => {
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await renderList({ endpointUrl: null, shareOpen: false });

    await screen.getByRole("button", { name: "Copy code" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(write).toHaveBeenCalledWith("PAIRCODE");
  });

  it("confirms only the button whose value was copied", async () => {
    using _write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await renderList({
      endpointUrl: "http://192.168.1.5:3773",
      shareOpen: true,
    });

    await screen.getByRole("button", { name: "Copy link" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy code only" })).toBeVisible();
  });

  it("opens the share panel once a mounted row becomes the new link and copies without the Clipboard API", async () => {
    using _write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    using execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
    const options = { endpointUrl: "http://192.168.1.5:3773", shareOpen: false };
    await using screen = await renderList(options);
    await expect.element(screen.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();

    await screen.rerender(list({ ...options, shareOpen: true }));
    await screen.getByRole("button", { name: "Copy link" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(execCommand).toHaveBeenCalledWith("copy");
  });
});
