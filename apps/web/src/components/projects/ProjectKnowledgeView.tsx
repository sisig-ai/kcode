import { scopeProjectRef } from "@kcode/client-runtime/environment";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@kcode/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@kcode/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { BookOpenIcon, BrainIcon, FileTextIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { isElectron } from "~/env";
import { environmentUnreachableAtom } from "../../state/presentation";
import {
  useProject,
  useProjectSnapshotReadyEnvironmentIds,
  useProjects,
  useServerConfigs,
} from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectKnowledgeEligible, useProjectKnowledgeSummary } from "../../state/projectKnowledge";
import { ProjectFavicon } from "../ProjectFavicon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ProjectArtifactsPanel } from "./ProjectArtifactsPanel";
import { ProjectMemoriesPanel } from "./ProjectMemoriesPanel";
import { ProjectWikiPanel } from "./ProjectWikiPanel";
import { useMachineLabel } from "../suites/suiteLease";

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

  if (project === null) {
    const missing = readyEnvironments.has(environmentId) || environmentUnreachable;
    return missing ? (
      <ProjectKnowledgeUnavailable message={<T>This project does not exist.</T>} />
    ) : (
      <ProjectKnowledgeLoading />
    );
  }
  if (serverConfig === undefined) {
    return environmentUnreachable ? (
      <ProjectKnowledgeUnavailable message={<T>This project does not exist.</T>} />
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
  const { environments } = useEnvironments();
  const machineLabel = useMachineLabel(environmentId);
  const displayName = resolveProjectDisplayTitle(project, projects, groupingSettings);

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
          <WorkspaceBreadcrumb ariaLabel={gt`Project knowledge breadcrumb`}>
            <WorkspaceBreadcrumbItem className="@max-[560px]/project-knowledge:hidden">
              <Link to="/" className="truncate text-muted-foreground hover:text-foreground">
                <T>Threads</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator className="@max-[560px]/project-knowledge:hidden">
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem>
              <h1 className="flex min-w-0 items-center gap-1.5">
                <ProjectFavicon project={project} className="size-3.5" />
                <WorkspaceBreadcrumbText>{displayName}</WorkspaceBreadcrumbText>
              </h1>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem current>
              <WorkspaceBreadcrumbText>
                <T>Knowledge</T>
              </WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {environments.filter((entry) => entry.connection.phase === "connected").length > 1 ? (
            <Badge size="sm" variant="outline">
              {machineLabel(environmentId)}
            </Badge>
          ) : null}
        </div>
        <div className="shrink-0">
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
                  <span>{m(entry.label)}</span>
                </Toggle>
              );
            })}
          </ToggleGroup>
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
    </SidebarInset>
  );
}
