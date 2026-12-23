import {
  buildProjectKnowledgeTargets,
  type ProjectKnowledgeTargetMachine,
} from "@kcode/client-runtime/state/project-knowledge-targets";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@kcode/client-runtime/state/project-grouping";
import type { EnvironmentId, ProjectId } from "@kcode/contracts";
import { resolveEnvironmentMachineKind } from "@kcode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronDownIcon, PlugIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedMachine } from "../../state/linkedThreadView";
import { useLinkedEnvironmentsFor } from "../../state/peerLinks";
import { projectKnowledgeEligible } from "../../state/projectKnowledge";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { LinkedEnvironmentConnectNotice } from "./ProjectKnowledgeLinkedConnect";
import type { ProjectKnowledgeTab } from "./ProjectKnowledgeView";

const TAB_ROUTES = {
  wiki: "/projects/$environmentId/$projectId/knowledge/wiki",
  artifacts: "/projects/$environmentId/$projectId/knowledge/artifacts",
  memory: "/projects/$environmentId/$projectId/knowledge/memory",
} as const satisfies Record<ProjectKnowledgeTab, string>;

function targetKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return `${environmentId}\u0000${projectId}`;
}

export function ProjectKnowledgeProjectPicker({
  environmentId,
  projectId,
  tab,
  currentTitle,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tab: ProjectKnowledgeTab;
  readonly currentTitle: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const { environments } = useEnvironments();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const [open, setOpen] = useState(false);
  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const connectedIds = connectedEnvironments.map((environment) => environment.environmentId);
  const linked = useLinkedEnvironmentsFor(connectedIds, open);
  const connectedInputs = open
    ? connectedEnvironments.map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
        projects: projects
          .filter(
            (project) =>
              project.environmentId === environment.environmentId &&
              projectKnowledgeEligible(project, serverConfigs.get(environment.environmentId)),
          )
          .map((project) => ({
            projectId: project.id,
            title: resolveProjectDisplayTitle(project, projects, groupingSettings),
          })),
      }))
    : [];
  const linkedInputs = open
    ? connectedEnvironments.flatMap((environment) => {
        const names = linked.byHost.get(environment.environmentId);
        if (names === undefined) return [];
        return [
          {
            viaEnvironmentId: environment.environmentId,
            environments: [...names].map(([id, label]) => ({ environmentId: id, label })),
          },
        ];
      })
    : [];
  const machines = open
    ? buildProjectKnowledgeTargets({
        connected: connectedInputs,
        linked: linkedInputs,
      }).filter((machine) => machine.state !== "connected" || machine.projects.length > 0)
    : [];
  const showHeadings =
    machines.length > 1 || machines.some((machine) => machine.state === "linked");
  const currentKey = targetKey(environmentId, projectId);
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const machineKind = (id: EnvironmentId) =>
    resolveEnvironmentMachineKind(environmentById.get(id)?.serverConfig ?? null);

  const choose = (value: string) => {
    for (const machine of machines) {
      for (const project of machine.projects) {
        if (targetKey(machine.environmentId, project.projectId) !== value) continue;
        if (machine.environmentId === environmentId && project.projectId === projectId) return;
        void navigate({
          to: TAB_ROUTES[tab],
          params: { environmentId: machine.environmentId, projectId: project.projectId },
          search: {},
        });
        return;
      }
    }
  };

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <Button
            variant="outline"
            size="xs"
            className="min-w-0 max-w-full shrink"
            aria-label={gt`Choose a project and machine`}
          />
        }
      >
        <EnvironmentMachineIcon
          kind={machineKind(environmentId)}
          className="size-3.5 shrink-0 opacity-80"
        />
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate" />}
          label={currentTitle}
          side="bottom"
          align="start"
        >
          {currentTitle}
        </SharedTooltipTrigger>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup align="start" width="content">
        {machines.map((machine) => (
          <MenuGroup key={machine.environmentId}>
            {showHeadings ? (
              <MenuGroupLabel>
                <span className="flex min-w-0 items-center gap-2">
                  <EnvironmentMachineIcon
                    kind={machineKind(machine.environmentId)}
                    className="size-3.5 shrink-0 opacity-80"
                  />
                  <span className="truncate">{machine.label}</span>
                </span>
              </MenuGroupLabel>
            ) : null}
            {machine.state === "linked" && machine.viaEnvironmentId !== undefined ? (
              <LinkedMachineMenuItem
                machine={machine}
                viaEnvironmentId={machine.viaEnvironmentId}
              />
            ) : (
              <ProjectItemsMenu machine={machine} currentKey={currentKey} onChoose={choose} />
            )}
          </MenuGroup>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function ProjectItemsMenu({
  machine,
  currentKey,
  onChoose,
}: {
  readonly machine: ProjectKnowledgeTargetMachine;
  readonly currentKey: string;
  readonly onChoose: (value: string) => void;
}) {
  return (
    <MenuRadioGroup
      value={currentKey}
      onValueChange={(value) => {
        if (typeof value === "string") onChoose(value);
      }}
    >
      {machine.projects.map((project) => (
        <MenuRadioItem
          key={project.projectId}
          value={targetKey(machine.environmentId, project.projectId)}
          closeOnClick
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate">{project.title}</span>
            <MenuRadioItemIndicator />
          </span>
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  );
}

function LinkedMachineMenuItem({
  machine,
  viaEnvironmentId,
}: {
  readonly machine: ProjectKnowledgeTargetMachine;
  readonly viaEnvironmentId: EnvironmentId;
}) {
  const gt = useGT();
  const connection = useConnectLinkedMachine({
    viaEnvironmentId,
    environmentId: machine.environmentId,
    label: machine.label,
  });
  const connecting = connection.state.phase === "connecting";
  const connect = async () => {
    const outcome = await connection.connect();
    if (outcome.type === "connected") {
      toastManager.add({
        type: "success",
        title: gt`Connected to ${{ label: machine.label }}`,
        description: gt`This device is paired with it and can manage its project knowledge.`,
      });
    }
  };
  return (
    <>
      <MenuItem closeOnClick={false} disabled={connecting} onClick={() => void connect()}>
        {connecting ? <Spinner size="sm" /> : <PlugIcon aria-hidden />}
        <span>
          {connecting
            ? gt`Connecting to ${{ label: machine.label }}…`
            : gt`Connect to ${{ label: machine.label }}`}
        </span>
      </MenuItem>
      <LinkedEnvironmentConnectNotice
        label={machine.label}
        state={connection.state}
        onEnterCode={connection.addWithCode}
        className="px-2 pb-1.5"
      />
    </>
  );
}
