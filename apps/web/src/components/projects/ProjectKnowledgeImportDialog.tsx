import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  defaultProjectKnowledgeImportMode,
  parseProjectKnowledgeSnapshotText,
  projectKnowledgeSnapshotFileTooLarge,
  projectKnowledgeTargetIsEmpty,
} from "@kcode/client-runtime/state/project-knowledge-snapshot-file";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@kcode/client-runtime/state/project-grouping";
import {
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  ProjectKnowledgeImportMode,
  ProjectKnowledgeSnapshot,
  ProjectKnowledgeSnapshotInspection,
} from "@kcode/contracts";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { UploadIcon } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { projectKnowledgeCommands, projectKnowledgeEligible } from "../../state/projectKnowledge";
import { useEnvironments } from "../../state/environments";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  importProjectKnowledgeSnapshotErrorMessage,
  inspectProjectKnowledgeSnapshotErrorMessage,
} from "./projectKnowledgeTeleport.logic";

type SourceKind = "file" | "project";
type Pending = "file" | "source" | "inspect" | "import" | null;

function targetKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return `${environmentId}\u0000${projectId}`;
}

export function ProjectKnowledgeImportDialog({
  environmentId,
  projectId,
  exportSnapshot,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly exportSnapshot: () => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const { environments } = useEnvironments();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const exportProjectSnapshot = useAtomCommand(projectKnowledgeCommands.exportProjectSnapshot, {
    reportFailure: false,
  });
  const inspectProjectSnapshot = useAtomCommand(projectKnowledgeCommands.inspectProjectSnapshot, {
    reportFailure: false,
  });
  const importProjectSnapshot = useAtomCommand(projectKnowledgeCommands.importProjectSnapshot, {
    reportFailure: false,
  });

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [sourceKind, setSourceKind] = useState<SourceKind>("file");
  const [sourceValue, setSourceValue] = useState<string | null>(null);
  const [step, setStep] = useState<"source" | "review">("source");
  const [snapshot, setSnapshot] = useState<ProjectKnowledgeSnapshot | null>(null);
  const [inspection, setInspection] = useState<ProjectKnowledgeSnapshotInspection | null>(null);
  const [selectedMode, setSelectedMode] = useState<ProjectKnowledgeImportMode | null>(null);
  const [backup, setBackup] = useState(true);
  const [backupFilename, setBackupFilename] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);

  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const connectedIds = new Set(
    connectedEnvironments.map((environment) => environment.environmentId),
  );
  const sourceOptions = connectedEnvironments
    .flatMap((environment) =>
      projects
        .filter(
          (project) =>
            project.environmentId === environment.environmentId &&
            !(project.environmentId === environmentId && project.id === projectId) &&
            projectKnowledgeEligible(project, serverConfigs.get(environment.environmentId)),
        )
        .map((project) => ({
          key: targetKey(project.environmentId, project.id),
          environmentId: project.environmentId,
          projectId: project.id,
          title: resolveProjectDisplayTitle(project, projects, groupingSettings),
          machineLabel: environment.label,
        })),
    )
    .filter((option) => connectedIds.has(option.environmentId));

  const resetSource = () => {
    setFailure(null);
    setSnapshot(null);
    setInspection(null);
    setSelectedMode(null);
    setBackup(true);
    setBackupFilename(null);
    setStep("source");
  };

  const chooseSourceKind = (next: SourceKind) => {
    if (pending !== null || next === sourceKind) return;
    setSourceKind(next);
    setSourceValue(null);
    resetSource();
  };

  const reviewSnapshot = async (candidate: ProjectKnowledgeSnapshot) => {
    setPending("inspect");
    setFailure(null);
    const result = await inspectProjectSnapshot({
      environmentId,
      input: { projectId, snapshot: candidate },
    });
    setPending(null);
    if (result._tag === "Failure") {
      setSnapshot(null);
      setInspection(null);
      setBackupFilename(null);
      setStep("source");
      setFailure(
        isAtomCommandInterrupted(result)
          ? null
          : inspectProjectKnowledgeSnapshotErrorMessage(squashAtomCommandFailure(result), m),
      );
      return;
    }
    setSnapshot(candidate);
    setInspection(result.value);
    setSelectedMode(null);
    setBackup(true);
    setBackupFilename(null);
    setFailure(null);
    setStep("review");
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) return;
    if (projectKnowledgeSnapshotFileTooLarge(file.size)) {
      resetSource();
      setFailure(gt`That file is not a project knowledge snapshot.`);
      return;
    }
    setPending("file");
    setFailure(null);
    const text = await file.text().catch(() => null);
    setPending(null);
    if (text === null) {
      resetSource();
      setFailure(gt`That file is not a project knowledge snapshot.`);
      return;
    }
    const parsed = parseProjectKnowledgeSnapshotText(text);
    if (!parsed.ok) {
      resetSource();
      setFailure(
        parsed.reason === "invalid-json"
          ? gt`That file is not valid JSON.`
          : gt`That file is not a project knowledge snapshot.`,
      );
      return;
    }
    await reviewSnapshot(parsed.snapshot);
  };

  const chooseSourceProject = async (value: string) => {
    if (pending !== null) return;
    const option = sourceOptions.find((candidate) => candidate.key === value);
    if (option === undefined) return;
    setSourceValue(value);
    resetSource();
    setPending("source");
    const exported = await exportProjectSnapshot({
      environmentId: option.environmentId,
      input: { projectId: option.projectId },
    });
    if (exported._tag === "Failure") {
      setSourceValue(null);
      setPending(null);
      setFailure(
        isAtomCommandInterrupted(exported)
          ? null
          : (thrownErrorMessage(squashAtomCommandFailure(exported), m) ??
              gt`I couldn't export that project's knowledge.`),
      );
      return;
    }
    setPending(null);
    await reviewSnapshot(exported.value);
  };

  const mode =
    inspection === null
      ? null
      : (selectedMode ?? defaultProjectKnowledgeImportMode(inspection.current));
  const mergeUnavailable =
    inspection !== null && inspection.merge.memories === 0 && inspection.merge.artifacts === 0;
  const targetEmpty = inspection !== null && projectKnowledgeTargetIsEmpty(inspection.current);
  const busy = pending !== null;

  const confirmImport = async () => {
    if (inspection === null || snapshot === null || mode === null || busy) return;
    if (mode === "merge" && mergeUnavailable) return;
    setPending("import");
    setFailure(null);
    if (mode === "replace" && !targetEmpty && backup && backupFilename === null) {
      const filename = await exportSnapshot();
      setPending(null);
      if (filename === null) {
        setFailure(m(msg("The backup export failed, so the import did not run.")));
        return;
      }
      setBackupFilename(filename);
      return;
    }
    const result = await importProjectSnapshot({
      environmentId,
      input: { projectId, snapshot, mode },
    });
    setPending(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setFailure(importProjectKnowledgeSnapshotErrorMessage(squashAtomCommandFailure(result), m));
      return;
    }
    const value = result.value;
    toastManager.add({
      type: "success",
      title: value.mode === "replace" ? gt`Knowledge replaced` : gt`Knowledge merged`,
      description: gt`Wrote ${plural(
        { memories: value.memories },
        {
          one: part`${{ memories: value.memories }} memory entry`,
          other: part`${{ memories: value.memories }} memory entries`,
        },
      )}, ${plural(
        { artifacts: value.artifacts },
        {
          one: part`${{ artifacts: value.artifacts }} Artifact`,
          other: part`${{ artifacts: value.artifacts }} Artifacts`,
        },
      )} and ${plural(
        { wikiPages: value.wikiPages },
        {
          one: part`${{ wikiPages: value.wikiPages }} wiki page`,
          other: part`${{ wikiPages: value.wikiPages }} wiki pages`,
        },
      )}. Search indexing continues in the background.`,
    });
    onClose();
  };

  const selectedSource = sourceOptions.find((option) => option.key === sourceValue) ?? null;
  const exportedAtLabel =
    inspection === null ? "" : formatDateTimeTimestamp(inspection.exportedAt, timestampFormat);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Import knowledge snapshot</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {step === "source" ? (
            <>
              <ToggleGroup
                aria-label={gt`Snapshot source`}
                variant="segmented"
                value={[sourceKind]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "file" || value === "project") chooseSourceKind(value);
                }}
              >
                <Toggle value="file" disabled={busy}>
                  <T>From a file</T>
                </Toggle>
                <Toggle value="project" disabled={busy}>
                  <T>From another project</T>
                </Toggle>
              </ToggleGroup>
              {sourceKind === "file" ? (
                <div className="space-y-2">
                  <input
                    ref={fileInputRef}
                    aria-label={gt`Snapshot file`}
                    accept=".json,application/json"
                    className="sr-only"
                    type="file"
                    onChange={(event) => void handleFileChange(event)}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {pending === "file" || pending === "inspect" ? (
                      <Spinner size="sm" />
                    ) : (
                      <UploadIcon />
                    )}
                    <T>Choose JSON file</T>
                  </Button>
                  <p className="text-muted-foreground text-xs">
                    <T>
                      Choose a project knowledge snapshot exported from KCode. The file is checked
                      before anything changes.
                    </T>
                  </p>
                  {pending === "inspect" ? (
                    <div className="flex items-center gap-2 text-muted-foreground text-xs">
                      <Spinner size="sm" />
                      <T>Inspecting snapshot…</T>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-2">
                  {sourceOptions.length === 0 ? (
                    <p className="text-muted-foreground text-xs">
                      <T>No other eligible projects are connected.</T>
                    </p>
                  ) : (
                    <Select
                      value={sourceValue}
                      disabled={busy}
                      onValueChange={(next) => {
                        if (typeof next === "string") void chooseSourceProject(next);
                      }}
                    >
                      <SelectTrigger aria-label={gt`Source project`}>
                        <SelectValue>
                          {(selected: string | null) => {
                            if (selected === null) return gt`Choose a project`;
                            const option = sourceOptions.find(
                              (candidate) => candidate.key === selected,
                            );
                            if (option === undefined) return gt`Choose a project`;
                            return (
                              <span className="flex min-w-0 items-center gap-2">
                                <span className="truncate">{option.title}</span>
                                <span className="truncate text-muted-foreground">
                                  {option.machineLabel}
                                </span>
                              </span>
                            );
                          }}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {connectedEnvironments.map((environment) => {
                          const options = sourceOptions.filter(
                            (option) => option.environmentId === environment.environmentId,
                          );
                          if (options.length === 0) return null;
                          return (
                            <SelectGroup key={environment.environmentId}>
                              <SelectGroupLabel>{environment.label}</SelectGroupLabel>
                              {options.map((option) => (
                                <SelectItem key={option.key} value={option.key}>
                                  <span className="truncate">{option.title}</span>
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          );
                        })}
                      </SelectPopup>
                    </Select>
                  )}
                  {pending === "source" ? (
                    <div className="flex items-center gap-2 text-muted-foreground text-xs">
                      <Spinner size="sm" />
                      {selectedSource === null ? (
                        <T>Exporting snapshot…</T>
                      ) : (
                        <span>
                          {gt`Exporting knowledge from ${{ project: selectedSource.title }}…`}
                        </span>
                      )}
                    </div>
                  ) : null}
                  {pending === "inspect" ? (
                    <div className="flex items-center gap-2 text-muted-foreground text-xs">
                      <Spinner size="sm" />
                      <T>Inspecting snapshot…</T>
                    </div>
                  ) : null}
                </div>
              )}
              {failure !== null ? (
                <p role="alert" className="text-destructive text-xs">
                  {failure}
                </p>
              ) : null}
            </>
          ) : inspection === null || mode === null ? null : (
            <>
              <div className="space-y-1 text-xs">
                <p className="font-medium text-foreground">
                  <T>
                    From <Var>{inspection.title}</Var>
                  </T>
                </p>
                {inspection.repository === null ? null : (
                  <p className="text-muted-foreground">
                    <T>Repository</T>: {inspection.repository.canonicalKey}
                  </p>
                )}
                <p className="text-muted-foreground">
                  <T>Exported</T>: {exportedAtLabel}
                </p>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead />
                    <TableHead>
                      <T>Incoming</T>
                    </TableHead>
                    <TableHead>
                      <T>Current</T>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow>
                    <TableCell>
                      <T>Memory entries</T>
                    </TableCell>
                    <TableCell>{inspection.incoming.memories}</TableCell>
                    <TableCell>{inspection.current.memories}</TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell>
                      <T>Artifacts</T>
                    </TableCell>
                    <TableCell>{inspection.incoming.artifacts}</TableCell>
                    <TableCell>{inspection.current.artifacts}</TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell>
                      <T>Wiki pages</T>
                    </TableCell>
                    <TableCell>{inspection.incoming.wikiPages}</TableCell>
                    <TableCell>{inspection.current.wikiPages}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
              <RadioGroup
                aria-label={gt`Import mode`}
                value={mode}
                onValueChange={(next) => {
                  if (next !== "merge" && next !== "replace") return;
                  setSelectedMode(next);
                  if (next !== "replace") setBackupFilename(null);
                }}
              >
                <label className="flex cursor-pointer items-start gap-3">
                  <Radio
                    value="merge"
                    disabled={mergeUnavailable || pending !== null}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-foreground">
                      <T>Merge</T>
                    </span>
                    <span className="block text-xs leading-snug text-muted-foreground">
                      {gt`Adds ${plural(
                        { memories: inspection.merge.memories },
                        {
                          one: part`${{ memories: inspection.merge.memories }} memory entry`,
                          other: part`${{ memories: inspection.merge.memories }} memory entries`,
                        },
                      )} and ${plural(
                        { artifacts: inspection.merge.artifacts },
                        {
                          one: part`${{ artifacts: inspection.merge.artifacts }} Artifact`,
                          other: part`${{ artifacts: inspection.merge.artifacts }} Artifacts`,
                        },
                      )}. Keeps everything already here and leaves the wiki as is.`}
                    </span>
                    {mergeUnavailable ? (
                      <span className="block text-xs leading-snug text-muted-foreground">
                        <T>
                          This snapshot has nothing new to add. Choose Replace to overwrite this
                          project's knowledge.
                        </T>
                      </span>
                    ) : null}
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-3">
                  <Radio value="replace" disabled={pending !== null} className="mt-0.5" />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-foreground">
                      <T>Replace</T>
                    </span>
                    <span className="block text-xs leading-snug text-muted-foreground">
                      {targetEmpty
                        ? gt`This project has no knowledge yet. The snapshot's memory, Artifacts and wiki will be written. Replace also takes the snapshot's wiki on/off and daily schedule settings.`
                        : gt`Removes the current ${plural(
                            { memories: inspection.current.memories },
                            {
                              one: part`${{ memories: inspection.current.memories }} memory entry`,
                              other: part`${{ memories: inspection.current.memories }} memory entries`,
                            },
                          )}, ${plural(
                            { artifacts: inspection.current.artifacts },
                            {
                              one: part`${{ artifacts: inspection.current.artifacts }} Artifact`,
                              other: part`${{ artifacts: inspection.current.artifacts }} Artifacts`,
                            },
                          )} and ${plural(
                            { wikiPages: inspection.current.wikiPages },
                            {
                              one: part`${{ wikiPages: inspection.current.wikiPages }} wiki page`,
                              other: part`${{ wikiPages: inspection.current.wikiPages }} wiki pages`,
                            },
                          )}, and replaces memory, Artifacts and wiki with the snapshot's contents. Replace also takes the snapshot's wiki on/off and daily schedule settings.`}
                    </span>
                  </span>
                </label>
              </RadioGroup>
              {mode === "replace" && !targetEmpty ? (
                <label className="flex cursor-pointer items-start gap-2 text-xs">
                  <Checkbox
                    checked={backup}
                    disabled={pending !== null}
                    onCheckedChange={(checked) => {
                      const next = checked === true;
                      setBackup(next);
                      if (!next) setBackupFilename(null);
                    }}
                  />
                  <span>
                    <T>Download a backup of this project's current knowledge first</T>
                  </span>
                </label>
              ) : null}
              {mode === "replace" && !targetEmpty && backup && backupFilename !== null ? (
                <p role="status" className="text-muted-foreground text-xs">
                  <T>
                    The backup was sent to your browser's downloads as <Var>{backupFilename}</Var>.
                    Check that it saved, then choose Replace knowledge again to import.
                  </T>
                </p>
              ) : null}
              {failure !== null ? (
                <p role="alert" className="text-destructive text-xs">
                  {failure}
                </p>
              ) : null}
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          {step === "review" && inspection !== null && mode !== null ? (
            <Button
              variant={mode === "replace" && !targetEmpty ? "destructive" : "default"}
              disabled={
                busy ||
                (mode === "merge" && mergeUnavailable) ||
                snapshot === null ||
                inspection === null
              }
              onClick={() => void confirmImport()}
            >
              {busy ? <Spinner size="sm" /> : null}
              {mode === "replace" ? <T>Replace knowledge</T> : <T>Merge knowledge</T>}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
