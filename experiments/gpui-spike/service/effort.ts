#!/usr/bin/env node
// GPUI spike effort seed (PK-012): upserts gpuiReplay (agent: effort-replay.ts) only on a
// verified disposable host (assertDisposableTempRoot) with fixed inputs. Fails closed
// unless a bounded server.getConfig poll plus scoped server.refreshProviders report
// gpuiReplay/multi-turn reasoningEffort low/medium/high (current medium); log fixed messages only.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assertDisposableTempRoot, delay, record, type HarnessContext } from "./run.ts";

// constants

export const GPUI_REPLAY_INSTANCE = "gpuiReplay";
export const GPUI_REPLAY_DRIVER = "acpRegistry";
export const GPUI_REPLAY_MODEL = "multi-turn";
export const GPUI_REPLAY_EFFORT_ID = "reasoningEffort";
export const GPUI_REPLAY_EFFORT_VALUES = ["low", "medium", "high"] as const;
export const GPUI_REPLAY_EFFORT_DEFAULT = "medium";

const VERIFY_TIMEOUT_MS = 90_000;
const SCOPED_REFRESH_ATTEMPTS = 6;
const POLL_INTERVAL_MS = 2_000;

// small helpers (same shapes service/tree.ts reads from getConfig)

type JsonRecord = Record<string, unknown>;

function plainRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function stringValue(recordValue: JsonRecord, key: string): string | undefined {
  const value = recordValue[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function listValue(recordValue: JsonRecord, key: string): Array<unknown> {
  const value = recordValue[key];
  return Array.isArray(value) ? value : [];
}

export interface EffortClient {
  readonly ws: {
    request(tag: string, payload: Record<string, unknown>): Promise<unknown>;
  };
}

interface EffortDescriptorCheck {
  readonly providerFound: boolean;
  readonly modelFound: boolean;
  readonly descriptorOk: boolean;
  readonly currentValue: string | null;
  readonly offered: ReadonlyArray<string>;
  readonly status: string | null;
}

function descriptorsOfModel(model: JsonRecord, profiles: JsonRecord | null): Array<JsonRecord> {
  const capabilities = plainRecord(model.capabilities);
  if (capabilities === null) return [];
  const inline = listValue(capabilities, "optionDescriptors")
    .map((entry) => plainRecord(entry))
    .filter((entry): entry is JsonRecord => entry !== null);
  if (inline.length > 0) return inline;
  const profileId = stringValue(capabilities, "optionProfileId");
  if (profileId === undefined || profiles === null) return [];
  const profile = profiles[profileId];
  return Array.isArray(profile)
    ? profile
        .map((entry) => plainRecord(entry))
        .filter((entry): entry is JsonRecord => entry !== null)
    : [];
}

function checkDescriptor(descriptor: JsonRecord | null): {
  readonly ok: boolean;
  readonly currentValue: string | null;
  readonly offered: ReadonlyArray<string>;
} {
  if (descriptor === null) return { ok: false, currentValue: null, offered: [] };
  const offered = listValue(descriptor, "options").flatMap((entry) => {
    const choice = plainRecord(entry);
    const id = choice === null ? undefined : stringValue(choice, "id");
    return id === undefined ? [] : [id];
  });
  const currentValue = stringValue(descriptor, "currentValue") ?? null;
  const ok =
    stringValue(descriptor, "id") === GPUI_REPLAY_EFFORT_ID &&
    stringValue(descriptor, "type") === "select" &&
    stringValue(descriptor, "role") === "reasoning" &&
    GPUI_REPLAY_EFFORT_VALUES.every((value) => offered.includes(value)) &&
    currentValue === GPUI_REPLAY_EFFORT_DEFAULT;
  return { ok, currentValue, offered };
}

function effortDescriptorInModels(
  models: ReadonlyArray<unknown>,
  profiles: JsonRecord | null,
): { readonly modelFound: boolean; readonly check: ReturnType<typeof checkDescriptor> } {
  const model = models
    .map((entry) => plainRecord(entry))
    .find((entry) => entry !== null && stringValue(entry, "slug") === GPUI_REPLAY_MODEL);
  if (model === undefined || model === null) {
    return { modelFound: false, check: checkDescriptor(null) };
  }
  const descriptor =
    descriptorsOfModel(model, profiles).find(
      (entry) => stringValue(entry, "id") === GPUI_REPLAY_EFFORT_ID,
    ) ?? null;
  return { modelFound: true, check: checkDescriptor(descriptor) };
}

function checkProviderEntry(
  provider: JsonRecord | null,
  profiles: JsonRecord | null,
): EffortDescriptorCheck {
  if (provider === null) {
    return {
      providerFound: false,
      modelFound: false,
      descriptorOk: false,
      currentValue: null,
      offered: [],
      status: null,
    };
  }
  // Machine catalog first; a cwd snapshot model list carries the same catalog
  // when the scoped reply omits machine models.
  const fromModels = effortDescriptorInModels(listValue(provider, "models"), profiles);
  const snapshotEffort = (): ReturnType<typeof checkDescriptor> | null => {
    for (const entry of listValue(provider, "workspaceSnapshots")) {
      const snapshot = plainRecord(entry);
      if (snapshot === null) continue;
      const fromSnapshotModels = effortDescriptorInModels(listValue(snapshot, "models"), profiles);
      if (fromSnapshotModels.modelFound) return fromSnapshotModels.check;
      const descriptors = listValue(snapshot, "optionDescriptors")
        .map((candidate) => plainRecord(candidate))
        .filter((candidate): candidate is JsonRecord => candidate !== null);
      const descriptor =
        descriptors.find((candidate) => stringValue(candidate, "id") === GPUI_REPLAY_EFFORT_ID) ??
        null;
      if (descriptor !== null) return checkDescriptor(descriptor);
    }
    return null;
  };
  const chosen = fromModels.check.ok ? fromModels.check : (snapshotEffort() ?? fromModels.check);
  return {
    providerFound: true,
    modelFound: fromModels.modelFound,
    descriptorOk: chosen.ok,
    currentValue: chosen.currentValue,
    offered: chosen.offered,
    status: stringValue(provider, "status") ?? null,
  };
}

function findProvider(providersValue: unknown, instanceId: string): JsonRecord | null {
  if (!Array.isArray(providersValue)) return null;
  for (const entry of providersValue) {
    const provider = plainRecord(entry);
    if (provider !== null && stringValue(provider, "instanceId") === instanceId) return provider;
  }
  return null;
}

// seed

/**
 * Upserts gpuiReplay on the disposable host reached through `client`, runs one
 * scoped refresh for the harness project directory, and polls server.getConfig
 * (bounded) until the catalog reports gpuiReplay + multi-turn + a valid
 * reasoningEffort select. Throws a fixed-message error on any failed check.
 */
export async function seedEffort(ctx: HarnessContext, client: EffortClient): Promise<void> {
  assertDisposableTempRoot(ctx.root);

  const wrapperPath = NodePath.join(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "effort-replay.ts",
  );
  let wrapperOk = false;
  try {
    const stat = NodeFS.lstatSync(wrapperPath);
    wrapperOk = stat.isFile() && !stat.isSymbolicLink();
  } catch {
    wrapperOk = false;
  }
  if (!wrapperOk) throw new Error("effort seed: effort-replay.ts wrapper is not a regular file");

  let settings: JsonRecord | null = null;
  try {
    settings = plainRecord(
      await client.ws.request("server.updateSettings", {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: GPUI_REPLAY_INSTANCE,
          instance: {
            driver: GPUI_REPLAY_DRIVER,
            displayName: "GPUI Replay (dev)",
            config: {
              source: "local",
              commandPath: process.execPath,
              commandArgs: [wrapperPath],
            },
          },
        },
      }),
    );
  } catch {
    settings = null;
  }
  const instances = settings === null ? null : plainRecord(settings.providerInstances);
  const stored = instances === null ? null : plainRecord(instances[GPUI_REPLAY_INSTANCE]);
  const storedConfig = stored === null ? null : plainRecord(stored.config);
  const storedArgs = storedConfig === null ? [] : listValue(storedConfig, "commandArgs");
  const upsertOk =
    stored !== null &&
    stringValue(stored, "driver") === GPUI_REPLAY_DRIVER &&
    storedConfig !== null &&
    stringValue(storedConfig, "source") === "local" &&
    stringValue(storedConfig, "commandPath") === process.execPath &&
    storedArgs.length === 1 &&
    storedArgs[0] === wrapperPath;
  record(
    "effort seed: gpuiReplay upserted via server.updateSettings",
    upsertOk,
    `instance=${GPUI_REPLAY_INSTANCE} driver=${GPUI_REPLAY_DRIVER} source=local commandIsExecPath=${String(
      storedConfig !== null && stringValue(storedConfig, "commandPath") === process.execPath,
    )} args=${storedArgs.length}`,
  );
  if (!upsertOk) throw new Error("effort seed: gpuiReplay upsert did not stick");

  // Bounded getConfig poll: the registry reconciles the new instance async.
  let catalog: EffortDescriptorCheck | null = null;
  const catalogDeadline = Date.now() + VERIFY_TIMEOUT_MS;
  for (;;) {
    try {
      const config = plainRecord(await client.ws.request("server.getConfig", {}));
      if (config !== null) {
        const profiles = plainRecord(config.modelCapabilityProfiles);
        const provider = findProvider(config.providers, GPUI_REPLAY_INSTANCE);
        catalog = checkProviderEntry(provider, profiles);
        if (catalog.providerFound && catalog.modelFound && catalog.descriptorOk) break;
      }
    } catch {
      // fixed-message failure below; the poll simply has not settled yet
    }
    if (Date.now() >= catalogDeadline) break;
    await delay(POLL_INTERVAL_MS);
  }
  const catalogOk =
    catalog !== null && catalog.providerFound && catalog.modelFound && catalog.descriptorOk;
  record(
    "effort seed: server.getConfig reports gpuiReplay multi-turn reasoningEffort",
    catalogOk,
    `provider=${String(catalog?.providerFound ?? false)} model=${String(catalog?.modelFound ?? false)} descriptorOk=${String(
      catalog?.descriptorOk ?? false,
    )} offered=${(catalog?.offered ?? []).join(",")} current=${catalog?.currentValue ?? "none"} status=${catalog?.status ?? "none"}`,
  );
  if (!catalogOk) {
    throw new Error("effort seed: getConfig did not report gpuiReplay multi-turn reasoningEffort");
  }

  // No workspaceSnapshotsOnDemand: gpuiReplay has no snapshotForCwd, so machine
  // models/descriptor prove the seed; an applicable snapshot override must match itself.
  let scoped: EffortDescriptorCheck | null = null;
  let scopedSnapshots = 0;
  let scopedMachineModel = false;
  let scopedMachineDescriptorOk = false;
  let scopedSnapshotOverride = false;
  let scopedSnapshotModel = false;
  let scopedSnapshotDescriptorOk = false;
  let scopedEvidenceOk = false;
  for (let attempt = 0; attempt < SCOPED_REFRESH_ATTEMPTS; attempt += 1) {
    try {
      const reply = plainRecord(
        await client.ws.request("server.refreshProviders", {
          instanceId: GPUI_REPLAY_INSTANCE,
          cwd: ctx.projectDir,
          fresh: true,
          refreshModels: true,
        }),
      );
      const provider = reply === null ? null : findProvider(reply.providers, GPUI_REPLAY_INSTANCE);
      if (provider !== null) {
        scopedSnapshots = listValue(provider, "workspaceSnapshots").length;
        scoped = checkProviderEntry(provider, null);
        const machine = effortDescriptorInModels(listValue(provider, "models"), null);
        scopedMachineModel = machine.modelFound;
        scopedMachineDescriptorOk = machine.check.ok;
        const applicable = listValue(provider, "workspaceSnapshots")
          .map((entry) => plainRecord(entry))
          .find(
            (snapshot): snapshot is JsonRecord =>
              snapshot !== null && stringValue(snapshot, "cwd") === ctx.projectDir,
          );
        if (
          applicable !== undefined &&
          (Array.isArray(applicable.models) ||
            Array.isArray(applicable.optionDescriptors) ||
            applicable.modelsPending === true)
        ) {
          scopedSnapshotOverride = true;
          if (Array.isArray(applicable.models)) {
            const fromSnapshot = effortDescriptorInModels(applicable.models, null);
            scopedSnapshotModel = fromSnapshot.modelFound;
            scopedSnapshotDescriptorOk = fromSnapshot.check.ok;
            scopedEvidenceOk = fromSnapshot.modelFound && fromSnapshot.check.ok;
          } else if (Array.isArray(applicable.optionDescriptors)) {
            const descriptor =
              listValue(applicable, "optionDescriptors")
                .map((entry) => plainRecord(entry))
                .find(
                  (entry): entry is JsonRecord =>
                    entry !== null && stringValue(entry, "id") === GPUI_REPLAY_EFFORT_ID,
                ) ?? null;
            const check = checkDescriptor(descriptor);
            scopedSnapshotModel = machine.modelFound;
            scopedSnapshotDescriptorOk = check.ok;
            scopedEvidenceOk = machine.modelFound && check.ok;
          } else {
            // modelsPending with no explicit models/descriptors: not settled yet.
            scopedSnapshotModel = false;
            scopedSnapshotDescriptorOk = false;
            scopedEvidenceOk = false;
          }
        } else {
          scopedSnapshotOverride = false;
          scopedSnapshotModel = false;
          scopedSnapshotDescriptorOk = false;
          scopedEvidenceOk = scoped.providerFound && machine.modelFound && machine.check.ok;
        }
        if (scopedEvidenceOk) break;
      }
    } catch {
      // bounded retry; fixed-message failure below
    }
    if (attempt < SCOPED_REFRESH_ATTEMPTS - 1) await delay(POLL_INTERVAL_MS);
  }
  const scopedOk = scopedEvidenceOk;
  record(
    "effort seed: scoped server.refreshProviders reports gpuiReplay",
    scopedOk,
    `provider=${String(scoped?.providerFound ?? false)} snapshots=${scopedSnapshots} descriptorOk=${String(
      scoped?.descriptorOk ?? false,
    )} offered=${(scoped?.offered ?? []).join(",")} current=${scoped?.currentValue ?? "none"} machineModel=${String(
      scopedMachineModel,
    )} machineDescriptorOk=${String(scopedMachineDescriptorOk)} snapshotOverride=${String(
      scopedSnapshotOverride,
    )} snapshotModel=${String(scopedSnapshotModel)} snapshotDescriptorOk=${String(
      scopedSnapshotDescriptorOk,
    )}`,
  );
  if (!scopedOk) throw new Error("effort seed: scoped refresh did not report gpuiReplay");
}
