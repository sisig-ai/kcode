import { scopeProjectRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  projectKnowledgeSnapshotFileName,
  snapshotTableCounts,
} from "@kcode/client-runtime/state/project-knowledge-snapshot-file";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@kcode/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { EnvironmentProject } from "@kcode/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  BookOpenIcon,
  BrainIcon,
  DownloadIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  PlugIcon,
  UploadIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { isElectron } from "~/env";
import { downloadJsonFile } from "~/lib/downloadFile";
import { environmentUnreachableAtom } from "../../state/presentation";
import {
  useProject,
  useProjectSnapshotReadyEnvironmentIds,
  useProjects,
  useServerConfigs,
} from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedMachine } from "../../state/linkedThreadView";
import { useLinkedEnvironmentsFor } from "../../state/peerLinks";
import {
  projectKnowledgeCommands,
  projectKnowledgeEligible,
  useProjectKnowledgeSummary,
} from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ProjectArtifactsPanel } from "./ProjectArtifactsPanel";
import { ProjectKnowledgeImportDialog } from "./ProjectKnowledgeImportDialog";
import { LinkedEnvironmentConnectNotice } from "./ProjectKnowledgeLinkedConnect";
import { ProjectKnowledgeProjectPicker } from "./ProjectKnowledgeProjectPicker";
import { ProjectMemoriesPanel } from "./ProjectMemoriesPanel";
import { ProjectWikiPanel } from "./ProjectWikiPanel";
import { serializeProjectKnowledgeSnapshot } from "./projectKnowledgeTeleport.logic";

const KNOWLEDGE_TABS = [
  { value: "wiki", label: msg("Wiki"), icon: BookOpenIcon },
  { value: "artifacts", label: msg("Artifacts"), icon: FileTextIcon },
  { value: "memory", label: msg("Memory"), icon: BrainIcon },
] as const satisfies ReadonlyArray<{
  readonly value: string;
  readonly label: string | Msg;
  readonly icon: LucideIcon;
}>;

export type ProjectKnowledgeTab = (typeof KNOWLEDGE_TABS)[number]["value"];

const TAB_ROUTES = {
  wiki: "/projects/$environmentId/$projectId/knowledge/wiki",
  artifacts: "/projects/$environmentId/$projectId/knowledge/artifacts",
  memory: "/projects/$environmentId/$projectId/knowledge/memory",
} as const satisfies Record<ProjectKnowledgeTab, string>;

export function ProjectKnowledgeView({
  environmentId,
  projectId,
  tab,
  artifact = null,
  slug = null,
  runId = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tab: ProjectKnowledgeTab;
  readonly artifact?: string | null | undefined;
  readonly slug?: string | null | undefined;
  readonly runId?: string | null | undefined;
}) {
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const readyEnvironments = useProjectSnapshotReadyEnvironmentIds();
  const environmentUnreachable = useAtomValue(environmentUnreachableAtom(environmentId));
  const serverConfig = useServerConfigs().get(environmentId);
  const { environments } = useEnvironments();
  const connectedEnvironmentIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);

  if (project === null) {
    const missing = readyEnvironments.has(environmentId) || environmentUnreachable;
    return missing ? (
      <ProjectKnowledgeMissing
        environmentId={environmentId}
        connectedEnvironmentIds={connectedEnvironmentIds}
      />
    ) : (
      <ProjectKnowledgeLoading />
    );
  }
  if (serverConfig === undefined) {
    return environmentUnreachable ? (
      <ProjectKnowledgeMissing
        environmentId={environmentId}
        connectedEnvironmentIds={connectedEnvironmentIds}
      />
    ) : (
      <ProjectKnowledgeLoading />
    );
  }
  if (!projectKnowledgeEligible(project, serverConfig)) {
    return (
      <ProjectKnowledgeUnavailable
        message={<T>Project knowledge is off for this project.</T>}
        showSettings
      />
    );
  }
  return (
    <ProjectKnowledgeContent
      key={`${environmentId}:${projectId}`}
      environmentId={environmentId}
      projectId={projectId}
      project={project}
      tab={tab}
      artifact={artifact}
      slug={slug}
      runId={runId}
    />
  );
}

function ProjectKnowledgeLoading() {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <div className="flex flex-col gap-3 p-6" aria-busy>
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-3 w-72" />
      </div>
    </SidebarInset>
  );
}

function ProjectKnowledgeUnavailable({
  message,
  showSettings = false,
}: {
  readonly message: ReactNode;
  readonly showSettings?: boolean;
}) {
  const navigate = useNavigate();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-foreground text-sm">{message}</p>
        <div className="flex items-center gap-2">
          {showSettings ? (
            <Button variant="outline" render={<Link to="/settings/general" />}>
              <T>Open settings</T>
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => void navigate({ to: "/" })}>
            <T>Back to chats</T>
          </Button>
        </div>
      </div>
    </SidebarInset>
  );
}

function ProjectKnowledgeMissing({
  environmentId,
  connectedEnvironmentIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}) {
  const hostIds = connectedEnvironmentIds.filter((id) => id !== environmentId);
  const routeConnected = connectedEnvironmentIds.includes(environmentId);
  const linked = useLinkedEnvironmentsFor(hostIds, !routeConnected && hostIds.length > 0);
  if (!routeConnected && hostIds.length > 0) {
    for (const hostId of hostIds) {
      const label = linked.byHost.get(hostId)?.get(environmentId);
      if (label !== undefined) {
        return (
          <ProjectKnowledgeLinkedUnavailable
            environmentId={environmentId}
            viaEnvironmentId={hostId}
            linkedLabel={label}
          />
        );
      }
    }
    if (linked.loading) return <ProjectKnowledgeLoading />;
  }
  return <ProjectKnowledgeUnavailable message={<T>This project does not exist.</T>} />;
}

function ProjectKnowledgeLinkedUnavailable({
  environmentId,
  viaEnvironmentId,
  linkedLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId: EnvironmentId;
  readonly linkedLabel: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const connection = useConnectLinkedMachine({
    viaEnvironmentId,
    environmentId,
    label: linkedLabel,
  });
  const connecting = connection.state.phase === "connecting";
  const connect = async () => {
    const outcome = await connection.connect();
    if (outcome.type === "connected") {
      toastManager.add({
        type: "success",
        title: gt`Connected to ${{ label: linkedLabel }}`,
        description: gt`This device is paired with it and can manage its project knowledge.`,
      });
    }
  };
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-foreground text-sm">
          <T>
            This project is on <Var>{linkedLabel}</Var>. Connect to it to manage its knowledge.
          </T>
        </p>
        <div className="flex items-center gap-2">
          <Button disabled={connecting} onClick={() => void connect()}>
            {connecting ? <Spinner size="sm" /> : <PlugIcon aria-hidden />}
            {connecting ? <T>Connecting…</T> : <T>Connect</T>}
          </Button>
          <Button variant="outline" onClick={() => void navigate({ to: "/" })}>
            <T>Back to chats</T>
          </Button>
        </div>
        <LinkedEnvironmentConnectNotice
          label={linkedLabel}
          state={connection.state}
          onEnterCode={connection.addWithCode}
        />
      </div>
    </SidebarInset>
  );
}

function ProjectKnowledgeContent({
  environmentId,
  projectId,
  project,
  tab,
  artifact,
  slug,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project: EnvironmentProject;
  readonly tab: ProjectKnowledgeTab;
  readonly artifact: string | null;
  readonly slug: string | null;
  readonly runId: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projects = useProjects();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const summary = useProjectKnowledgeSummary(environmentId, projectId);
  const displayName = resolveProjectDisplayTitle(project, projects, groupingSettings);
  const canImport = useAtomValue(
    projectKnowledgeCommands.importProjectSnapshot.permissionAtom(environmentId),
  );
  const { exporting, exportSnapshot } = useProjectKnowledgeExport(environmentId, projectId);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const openTab = (next: ProjectKnowledgeTab) => {
    if (next === tab) return;
    void navigate({ to: TAB_ROUTES[next], params: { environmentId, projectId }, search: {} });
  };
  const selectArtifact = (name: string | null) => {
    void navigate({
      to: TAB_ROUTES.artifacts,
      params: { environmentId, projectId },
      search: name === null ? {} : { artifact: name },
    });
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader
        electron={isElectron}
        reserveNativeControls={false}
        className="@container/project-knowledge relative gap-3 bg-background"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceBreadcrumb
            ariaLabel={gt`Project knowledge breadcrumb`}
            className="min-w-0 flex-1"
          >
            <WorkspaceBreadcrumbItem className="@max-[560px]/project-knowledge:hidden">
              <Link to="/" className="truncate text-muted-foreground hover:text-foreground">
                <T>Threads</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator className="@max-[560px]/project-knowledge:hidden">
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem className="min-w-0 shrink">
              <ProjectKnowledgeProjectPicker
                environmentId={environmentId}
                projectId={projectId}
                tab={tab}
                currentTitle={displayName}
              />
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator className="@max-[380px]/project-knowledge:hidden">
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem current>
              <h1 className="@max-[380px]/project-knowledge:sr-only min-w-0">
                <WorkspaceBreadcrumbText>
                  <T>Knowledge</T>
                </WorkspaceBreadcrumbText>
                <span className="sr-only"> {displayName}</span>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <ToggleGroup
            aria-label={gt`Project knowledge`}
            variant="segmented"
            value={[tab]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "wiki" || value === "memory" || value === "artifacts") openTab(value);
            }}
          >
            {KNOWLEDGE_TABS.map((entry) => {
              const Icon = entry.icon;
              return (
                <Toggle key={entry.value} value={entry.value}>
                  <Icon aria-hidden className="size-3.5" />
                  <span
                    className={
                      entry.value === tab ? undefined : "@max-[560px]/project-knowledge:sr-only"
                    }
                  >
                    {m(entry.label)}
                  </span>
                </Toggle>
              );
            })}
          </ToggleGroup>
          <Menu open={actionsOpen} onOpenChange={setActionsOpen}>
            <MenuTrigger
              render={
                <Button variant="ghost" size="icon-sm" aria-label={gt`Project knowledge actions`} />
              }
            >
              {exporting ? <Spinner size="sm" /> : <MoreHorizontalIcon />}
            </MenuTrigger>
            <MenuPopup align="end" width="content">
              <MenuItem
                disabled={exporting}
                onClick={() => {
                  setActionsOpen(false);
                  void exportSnapshot();
                }}
              >
                {exporting ? <Spinner size="sm" /> : <DownloadIcon />}
                <MenuItemLabel>
                  <T>Export snapshot</T>
                </MenuItemLabel>
              </MenuItem>
              {canImport ? (
                <MenuItem
                  onClick={() => {
                    setActionsOpen(false);
                    setImportOpen(true);
                  }}
                >
                  <UploadIcon />
                  <MenuItemLabel>
                    <T>Import snapshot…</T>
                  </MenuItemLabel>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === "wiki" ? (
          <ProjectWikiPanel
            key={`${environmentId}:${projectId}`}
            environmentId={environmentId}
            projectId={projectId}
            summary={summary}
            slug={slug}
            runId={runId}
          />
        ) : tab === "memory" ? (
          <ProjectMemoriesPanel
            key={`${environmentId}:${projectId}`}
            environmentId={environmentId}
            projectId={projectId}
            summary={summary}
          />
        ) : (
          <ProjectArtifactsPanel
            key={`${environmentId}:${projectId}`}
            environmentId={environmentId}
            projectId={projectId}
            summary={summary}
            artifact={artifact}
            onArtifactChange={selectArtifact}
          />
        )}
      </div>
      {importOpen && canImport ? (
        <ProjectKnowledgeImportDialog
          environmentId={environmentId}
          projectId={projectId}
          exportSnapshot={exportSnapshot}
          onClose={() => setImportOpen(false)}
        />
      ) : null}
    </SidebarInset>
  );
}

function useProjectKnowledgeExport(environmentId: EnvironmentId, projectId: ProjectId) {
  const gt = useGT();
  const m = useMessages();
  const exportProjectSnapshot = useAtomCommand(projectKnowledgeCommands.exportProjectSnapshot, {
    reportFailure: false,
  });
  const [exporting, setExporting] = useState(false);

  const exportSnapshot = async (): Promise<string | null> => {
    if (exporting) return null;
    setExporting(true);
    const result = await exportProjectSnapshot({ environmentId, input: { projectId } });
    setExporting(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return null;
      toastManager.add({
        type: "error",
        title: gt`Couldn't export this project's knowledge.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
      return null;
    }
    const snapshot = result.value;
    const filename = projectKnowledgeSnapshotFileName(snapshot.title, new Date());
    downloadJsonFile(filename, serializeProjectKnowledgeSnapshot(snapshot));
    const counts = snapshotTableCounts(snapshot);
    toastManager.add({
      type: "success",
      title: gt`Knowledge snapshot exported`,
      description: gt`${plural(
        { memories: counts.memories },
        {
          one: part`${{ memories: counts.memories }} memory entry`,
          other: part`${{ memories: counts.memories }} memory entries`,
        },
      )}, ${plural(
        { artifacts: counts.artifacts },
        {
          one: part`${{ artifacts: counts.artifacts }} Artifact`,
          other: part`${{ artifacts: counts.artifacts }} Artifacts`,
        },
      )} and ${plural(
        { wikiPages: counts.wikiPages },
        {
          one: part`${{ wikiPages: counts.wikiPages }} wiki page`,
          other: part`${{ wikiPages: counts.wikiPages }} wiki pages`,
        },
      )}.`,
    });
    return filename;
  };

  return { exporting, exportSnapshot };
}
