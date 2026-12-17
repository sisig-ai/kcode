import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@kcode/client-runtime/link-request";
import { createPeerLinkEnvironmentAtoms } from "@kcode/client-runtime/state/peerLinks";
import { EnvironmentId } from "@kcode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";
import {
  connectedEnvironmentIdsAtom,
  environmentIdentitiesAtom,
  environmentPresentations,
} from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(
      get(environmentPresentations.presentationAtom(environmentId))?.serverConfig,
    ),
  ).pipe(Atom.withLabel(`mobile-peer-links:offered:${environmentId}`)),
);

const OFFERS_NO_LINKS_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-peer-links:offered:none"),
);
const EMPTY_IDENTITIES_ATOM = Atom.make<
  ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
>([]).pipe(Atom.withLabel("mobile-peer-links:identities:empty"));
const EMPTY_CONNECTED_IDS_ATOM = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(
  Atom.withLabel("mobile-peer-links:connected:empty"),
);
const EMPTY_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

export interface LinkedEnvironmentLink {
  /** The connected environment this app can ask for a pairing here. */
  readonly viaEnvironmentId: EnvironmentId;
  /** The machine the link points to. */
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

const EMPTY_LINKED_ENVIRONMENT_LINKS: ReadonlyArray<LinkedEnvironmentLink> = [];
const EMPTY_LINKED_ENVIRONMENT_LINKS_ATOM = Atom.make(EMPTY_LINKED_ENVIRONMENT_LINKS).pipe(
  Atom.withLabel("mobile-peer-links:linked-environments:none"),
);

const linkedEnvironmentLinksAtom = Atom.family((key: string) => {
  const environmentIds = key.split("\0").map((id) => EnvironmentId.make(id));
  return Atom.make((get): ReadonlyArray<LinkedEnvironmentLink> => {
    const identities = get(environmentIdentitiesAtom);
    const nameById = new Map(identities.map((entry) => [entry.environmentId, entry.label]));
    const links: Array<LinkedEnvironmentLink> = [];
    const indexByEnvironment = new Map<EnvironmentId, number>();
    const viaPermissions = new Map<EnvironmentId, boolean>();
    const canPair = (viaEnvironmentId: EnvironmentId) => {
      let permitted = viaPermissions.get(viaEnvironmentId);
      if (permitted === undefined) {
        permitted = get(peerLinkEnvironment.pairClient.permissionAtom(viaEnvironmentId));
        viaPermissions.set(viaEnvironmentId, permitted);
      }
      return permitted;
    };
    for (const viaEnvironmentId of environmentIds) {
      if (!get(offersLinkedEnvironmentsAtom(viaEnvironmentId))) continue;
      const result = get(peerLinkEnvironment.names({ environmentId: viaEnvironmentId, input: {} }));
      if (!AsyncResult.isSuccess(result)) continue;
      for (const link of result.value.links) {
        const existingIndex = indexByEnvironment.get(link.environmentId);
        if (existingIndex === undefined) {
          indexByEnvironment.set(link.environmentId, links.length);
          links.push({
            viaEnvironmentId,
            environmentId: link.environmentId,
            label: nameById.get(link.environmentId) ?? link.label,
          });
          continue;
        }
        const existing = links[existingIndex]!;
        if (!canPair(existing.viaEnvironmentId) && canPair(viaEnvironmentId)) {
          links[existingIndex] = { ...existing, viaEnvironmentId };
        }
      }
    }
    return links.length === 0 ? EMPTY_LINKED_ENVIRONMENT_LINKS : links;
  }).pipe(Atom.withLabel(`mobile-peer-links:linked-environments:${key}`));
});

/**
 * The machines linked from any of `environmentIds`, in sorted environment id order so the same
 * set always yields the same list. When several environments link one machine, the first that has
 * the `pairClient` permission is offered. Pass null to skip reading any link list, as a closed
 * picker or an available page must not probe linked machines.
 */
export function useLinkedEnvironmentLinks(
  environmentIds: ReadonlyArray<EnvironmentId> | null,
): ReadonlyArray<LinkedEnvironmentLink> {
  const key =
    environmentIds === null || environmentIds.length === 0
      ? null
      : [...environmentIds].sort().join("\0");
  return useAtomValue(
    key === null ? EMPTY_LINKED_ENVIRONMENT_LINKS_ATOM : linkedEnvironmentLinksAtom(key),
  );
}

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine this app is not connected to and the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
): ReadonlyMap<EnvironmentId, string> {
  const offered = useAtomValue(
    environmentId === null ? OFFERS_NO_LINKS_ATOM : offersLinkedEnvironmentsAtom(environmentId),
  );
  const queried = offered ? environmentId : null;
  const identities = useAtomValue(offered ? environmentIdentitiesAtom : EMPTY_IDENTITIES_ATOM);
  const links = useEnvironmentQuery(
    queried === null ? null : peerLinkEnvironment.names({ environmentId: queried, input: {} }),
  );
  const wantedOthers =
    queried === null ? [] : [...new Set(wanted)].filter((id) => id !== queried).sort();
  // Select only the disconnected subset of `wanted` as a primitive so unrelated host churn does not re-render callers.
  const missingKey = useAtomValue(
    wantedOthers.length > 0 ? connectedEnvironmentIdsAtom : EMPTY_CONNECTED_IDS_ATOM,
    (connectedIds) =>
      wantedOthers.length === 0
        ? ""
        : wantedOthers.filter((id) => !connectedIds.includes(id)).join("\0"),
  );
  const refreshKey = queried === null || missingKey === "" ? "" : `${queried}\0${missingKey}`;
  const registry = useContext(RegistryContext);
  const refreshLacking = useEffectEvent(() => {
    if (queried === null || wantedOthers.length === 0) return;
    const connectedIds = registry.get(connectedEnvironmentIdsAtom);
    const missing = wantedOthers.filter((id) => !connectedIds.includes(id));
    if (missing.length > 0) peerLinkEnvironment.refreshNamesLacking(registry, queried, missing);
  });
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- links made outside this app are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (refreshKey !== "") refreshLacking();
  }, [refreshKey]);
  const linkRows = links.data?.links;
  return useMemo(
    () =>
      offered && linkRows && linkRows.length > 0
        ? linkedEnvironmentNames({ links: linkRows, environments: identities })
        : EMPTY_LINKED_ENVIRONMENTS,
    [identities, linkRows, offered],
  );
}

/**
 * The user's other machines, for picking one to link `environmentId` to,
 * including those only on their KCode Connect account. Reads that environment's
 * links only while `enabled`, since listing them asks every linked machine
 * whether it answers.
 */
export function useLinkableMachines(environmentId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // Connect hosts are listed only once something asked for them, so ask on open.
  const discoverIfUnasked = useEffectEvent(() => {
    if (discovery.environments.size === 0 && !discovery.refreshing) void refreshDiscovery();
  });
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- discovery follows the picker's visibility, which a card's mount or a dialog's open sets
  useEffect(() => {
    if (enabled) discoverIfUnasked();
  }, [enabled]);
  const links = useEnvironmentQuery(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links: links.data?.links ?? [],
    connect: discovery.environments,
  });
}
