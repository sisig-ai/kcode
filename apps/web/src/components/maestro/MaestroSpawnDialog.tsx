import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  RuntimeMode,
} from "@kcode/contracts";
import { MAESTRO_PROJECT_ID, MAESTRO_RUNTIME_MODE } from "@kcode/contracts";
import type { EnvironmentProject } from "@kcode/client-runtime/state/shell";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Textarea } from "../ui/textarea";
import { useProjects } from "~/state/entities";
import { createModelSelection } from "@kcode/shared/model";
import { composeMaestroSpawnMessage } from "./maestro.logic";
import { useMaestroProviderCatalog } from "./useMaestroProviderCatalog";
import type { ProviderInstanceEntry } from "~/providerInstances";
import type { ModelEsque } from "../chat/providerIconUtils";

export const MAESTRO_SPAWN_AUTO_MODEL = "auto";

export interface MaestroSpawnFormState {
  readonly projectId: string;
  readonly model: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompt: string;
}

export function initialMaestroSpawnFormState(
  projects: ReadonlyArray<EnvironmentProject>,
): MaestroSpawnFormState {
  return {
    projectId: projects[0]?.id ?? "",
    model: MAESTRO_SPAWN_AUTO_MODEL,
    runtimeMode: MAESTRO_RUNTIME_MODE,
    prompt: "",
  };
}

function encodeModelValue(instanceId: string, model: string): string {
  return `${instanceId}|${model}`;
}

function decodeModelValue(value: string): ModelSelection | null {
  const separator = value.indexOf("|");
  if (separator <= 0) return null;
  return createModelSelection(
    value.slice(0, separator) as ModelSelection["instanceId"],
    value.slice(separator + 1),
  );
}

/** The instruction the dialog hands to Maestro, or null when it is incomplete. */
export function resolveMaestroSpawnMessage(input: {
  readonly state: MaestroSpawnFormState;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
}): string | null {
  const project =
    input.projects.find((candidate) => candidate.id === input.state.projectId) ?? input.projects[0];
  const prompt = input.state.prompt.trim();
  if (!project || prompt.length === 0) return null;
  const modelSelection = decodeModelValue(input.state.model);
  const entry = modelSelection
    ? input.entries.find((candidate) => candidate.instanceId === modelSelection.instanceId)
    : undefined;
  const modelLabel = modelSelection
    ? (input.modelOptionsByInstance
        .get(modelSelection.instanceId)
        ?.find((option) => option.slug === modelSelection.model)?.name ?? modelSelection.model)
    : null;
  return composeMaestroSpawnMessage({
    projectTitle: project.title,
    projectId: project.id,
    providerLabel: entry?.displayName ?? null,
    modelLabel,
    runtimeModeLabel: input.state.runtimeMode,
    prompt,
  });
}

/**
 * The dialog's fields, without the dialog. Presentational on purpose: the same
 * form has to render in tests and inside a portal mounted above every surface.
 */
export function MaestroSpawnFields({
  state,
  onChange,
  projects,
  entries,
  modelOptionsByInstance,
}: {
  readonly state: MaestroSpawnFormState;
  readonly onChange: (next: MaestroSpawnFormState) => void;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
}) {
  const messages = useMessages();
  const gt = useGT();
  const selectedProject = projects.find((project) => project.id === state.projectId) ?? projects[0];
  const modelSelection = decodeModelValue(state.model);
  const modelLabel = modelSelection
    ? (modelOptionsByInstance
        .get(modelSelection.instanceId)
        ?.find((option) => option.slug === modelSelection.model)?.name ?? modelSelection.model)
    : null;

  return (
    <>
      <div className="space-y-1.5">
        <label className="text-muted-foreground text-xs" htmlFor="maestro-spawn-project">
          <T>Project</T>
        </label>
        {projects.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            <T>No projects on this machine yet. Add one, then spawn into it.</T>
          </p>
        ) : (
          <Select
            value={selectedProject?.id ?? ""}
            onValueChange={(value) => {
              if (typeof value === "string") onChange({ ...state, projectId: value });
            }}
          >
            <SelectTrigger id="maestro-spawn-project" size="sm" className="w-full">
              <SelectValue>{selectedProject?.title ?? <T>Select a project</T>}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
      </div>
      <div className="space-y-1.5">
        <label className="text-muted-foreground text-xs" htmlFor="maestro-spawn-model">
          <T>Model</T>
        </label>
        <Select
          value={state.model}
          onValueChange={(value) => {
            if (typeof value === "string") onChange({ ...state, model: value });
          }}
        >
          <SelectTrigger id="maestro-spawn-model" size="sm" className="w-full">
            <SelectValue>{modelLabel ?? <T>Maestro decides</T>}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            <SelectItem value={MAESTRO_SPAWN_AUTO_MODEL}>
              <T>Maestro decides</T>
            </SelectItem>
            {entries.map((entry) => (
              <SelectGroup key={entry.instanceId}>
                <SelectGroupLabel>{entry.displayName}</SelectGroupLabel>
                {(modelOptionsByInstance.get(entry.instanceId) ?? []).map((option) => (
                  <SelectItem
                    key={`${entry.instanceId}|${option.slug}`}
                    value={encodeModelValue(entry.instanceId, option.slug)}
                  >
                    {option.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="space-y-1.5">
        <label className="text-muted-foreground text-xs" htmlFor="maestro-spawn-mode">
          <T>Runtime mode</T>
        </label>
        <Select
          value={state.runtimeMode}
          onValueChange={(value) => {
            if (typeof value === "string") {
              onChange({ ...state, runtimeMode: value as RuntimeMode });
            }
          }}
        >
          <SelectTrigger id="maestro-spawn-mode" size="sm" className="w-full">
            <SelectValue>{messages(runtimeModeConfig[state.runtimeMode].label)}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {runtimeModeOptions.map((mode) => (
              <SelectItem key={mode} value={mode}>
                {messages(runtimeModeConfig[mode].label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="space-y-1.5">
        <label className="text-muted-foreground text-xs" htmlFor="maestro-spawn-prompt">
          <T>What should it build?</T>
        </label>
        <Textarea
          id="maestro-spawn-prompt"
          value={state.prompt}
          onChange={(event) => onChange({ ...state, prompt: event.currentTarget.value })}
          rows={4}
          placeholder={gt`Fix the failing test in the sidebar suite`}
        />
      </div>
    </>
  );
}

/**
 * Maestro spawns threads through its own tools, so this dialog is a shortcut,
 * not a second RPC: it composes one structured instruction into the panel's
 * conversation and Maestro does the spawning, model choice included.
 */
export function MaestroSpawnDialog({
  open,
  environmentId,
  onOpenChange,
  onCompose,
}: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCompose: (message: string) => void;
}) {
  const projects = useProjects();
  const environmentProjects = projects.filter(
    (project) => project.environmentId === environmentId && project.id !== MAESTRO_PROJECT_ID,
  );
  const { entries, modelOptionsByInstance } = useMaestroProviderCatalog(environmentId);
  const [state, setState] = useState<MaestroSpawnFormState>(() =>
    initialMaestroSpawnFormState(environmentProjects),
  );

  const message = resolveMaestroSpawnMessage({
    state,
    projects: environmentProjects,
    entries,
    modelOptionsByInstance,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Spawn a thread</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <MaestroSpawnFields
            state={state}
            onChange={setState}
            projects={environmentProjects}
            entries={entries}
            modelOptionsByInstance={modelOptionsByInstance}
          />
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={message === null}
            onClick={() => {
              if (message === null) return;
              onCompose(message);
              setState((current) => ({ ...current, prompt: "" }));
              onOpenChange(false);
            }}
          >
            <T>Ask Maestro to spawn</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
